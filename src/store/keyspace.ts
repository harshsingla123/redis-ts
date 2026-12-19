/**
 * The keyspace: maps keys to values and tracks expiry.
 *
 * Keys are binary-safe in Redis, so callers turn key bytes into strings with `latin1`, which maps
 * every byte to one character and back without loss.
 *
 * Expiry works in two ways, as in Redis. Lazy: a key is checked whenever a command touches it.
 * Active: `activeExpireCycle` sweeps keys that have a TTL in the background, so expired keys
 * nobody reads again still free their memory.
 *
 * With `maxmemory` set, `evict` deletes keys chosen by `policy` while the data's estimated size
 * (see memory.ts) is over the limit, as Redis does before each command.
 */
import { sizeOf, type EvictionPolicy } from './memory.js';

/** One client's WATCHed keys. Its EXEC fails if any of them changes first, as in Redis. */
export class Watch {
  /** Set when a watched key changed. */
  dirty = false;
  /** Each watched key, and whether it had already expired (but not been deleted) at WATCH. */
  readonly keys = new Map<string, boolean>();
}

export class Keyspace {
  private readonly values = new Map<string, unknown>();
  /** Absolute expiry times in Unix milliseconds, only for keys that have one. */
  private readonly expires = new Map<string, number>();
  /**
   * True while the AOF is replayed. Expiry is paused then, as in Redis: a key that was alive when a
   * command was logged must still be there when that command runs again, or the replay would go
   * another way. Expired keys are removed once loading ends.
   */
  loading = false;
  /**
   * True on a replica. Only the primary deletes expired keys (and sends DEL to its replicas), so
   * the copies cannot drift apart; a replica just hides expired keys from reads, as Redis does.
   */
  replica = false;
  /**
   * Called when an expired or evicted key is deleted, so the deletion can be sent to replicas and
   * the AOF.
   */
  onExpire: ((key: string) => void) | undefined;
  /** Most bytes the data may use, as estimated by memory.ts; 0 means no limit. */
  maxmemory = 0;
  policy: EvictionPolicy = 'noeviction';
  /** Keys deleted by eviction so far (Redis' evicted_keys). */
  evictedKeys = 0;
  /** Expired keys deleted so far (Redis' expired_keys). */
  expiredKeys = 0;
  /** Each key's size when last measured, their total, and the keys changed since then. */
  private readonly sizes = new Map<string, number>();
  private used = 0;
  private readonly resized = new Set<string>();
  /** Keys from least to most recently used, kept only under an LRU policy. */
  private readonly recency = new Set<string>();
  /** Where the active sweep stopped, so each call carries on instead of rechecking the same keys. */
  private cursor: Iterator<[string, number]> = this.expires.entries();
  /** The clients watching each key. */
  private readonly watchers = new Map<string, Set<Watch>>();

  /** Number of keys, counting expired ones not removed yet (same as Redis' DBSIZE). */
  get size(): number {
    return this.values.size;
  }

  /** Number of keys with an expiry time. */
  get volatileKeys(): number {
    return this.expires.size;
  }

  /** Returns the value, or undefined if the key is missing or has expired. */
  get(key: string): unknown {
    const expiresAt = this.expires.get(key);
    // Same rule as Redis: a key is expired once the clock has passed its expiry time.
    if (expiresAt !== undefined && !this.loading && Date.now() > expiresAt) {
      if (!this.replica) this.expire(key);
      return undefined;
    }
    const value = this.values.get(key);
    if (value !== undefined) this.markUsed(key);
    return value;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  /** Stores a value. Its old expiry is dropped, unless keepTtl is set (as INCR does). */
  set(key: string, value: unknown, keepTtl = false): void {
    if (!keepTtl) this.expires.delete(key);
    this.values.set(key, value);
    this.markUsed(key);
    this.touch(key);
  }

  /** Returns true if the key existed (and had not expired). */
  delete(key: string): boolean {
    const existed = this.has(key);
    this.remove(key);
    if (existed) this.touch(key);
    return existed;
  }

  /** Sets an absolute expiry time in Unix milliseconds. Returns false if the key does not exist. */
  setExpiry(key: string, expiresAtMs: number): boolean {
    if (!this.has(key)) return false;
    this.expires.set(key, expiresAtMs);
    this.touch(key);
    return true;
  }

  /** The key's expiry time in Unix milliseconds, or undefined if it is missing or has none. */
  getExpiry(key: string): number | undefined {
    return this.has(key) ? this.expires.get(key) : undefined;
  }

  /** Removes the key's expiry. Returns true if it had one. */
  persist(key: string): boolean {
    const removed = this.has(key) && this.expires.delete(key);
    if (removed) this.touch(key);
    return removed;
  }

  /**
   * Records that a key changed, failing the transactions that watch it. set, delete, setExpiry
   * and persist do this themselves; commands that change a collection in place call it, where
   * Redis does (only when something really changed: SADD of an existing member does not).
   * The key's size is measured again before memory is next checked.
   */
  touch(key: string): void {
    this.resized.add(key);
    for (const watch of this.watchers.get(key) ?? []) watch.dirty = true;
  }

  /** Estimated bytes the data uses, compared with maxmemory (Redis' used_memory). */
  get usedMemory(): number {
    for (const key of this.resized) {
      const value = this.values.get(key);
      const size = value === undefined ? 0 : sizeOf(key, value);
      this.used += size - (this.sizes.get(key) ?? 0);
      if (value === undefined) this.sizes.delete(key);
      else this.sizes.set(key, size);
    }
    this.resized.clear();
    return this.used;
  }

  /**
   * Called before each command, as in Redis: while the data is over maxmemory, deletes keys the
   * policy allows. Returns false if it is still over (noeviction, or no key the policy may take),
   * so commands that need memory must be refused. A replica never evicts: its primary's DELs keep
   * it in step, as with Redis' default replica-ignore-maxmemory.
   */
  evict(): boolean {
    if (this.maxmemory === 0 || this.replica || this.loading) return true;
    while (this.usedMemory > this.maxmemory) {
      const key = this.victim();
      if (key === undefined) return false;
      this.remove(key);
      this.onExpire?.(key);
      this.touch(key);
      this.evictedKeys++;
    }
    return true;
  }

  /** The key the policy evicts next, or undefined if there is none. */
  private victim(): string | undefined {
    switch (this.policy) {
      case 'allkeys-lru':
        return first(this.recency);
      case 'volatile-lru':
        for (const key of this.recency) if (this.expires.has(key)) return key;
        return undefined;
      case 'allkeys-random':
        return pickRandom(this.values.keys(), this.values.size);
      case 'volatile-random':
        return pickRandom(this.expires.keys(), this.expires.size);
      case 'volatile-ttl': {
        // shortcut: scans every key with a TTL per eviction; sample a few, as Redis does, if
        // eviction gets slow with many of them.
        let soonest: string | undefined;
        let soonestAt = Infinity;
        for (const [key, at] of this.expires) {
          if (at < soonestAt) [soonest, soonestAt] = [key, at];
        }
        return soonest;
      }
      case 'noeviction':
        return undefined;
    }
  }

  /** Moves the key to the most recently used end, under an LRU policy. */
  private markUsed(key: string): void {
    if (!this.policy.endsWith('-lru')) return;
    this.recency.delete(key);
    this.recency.add(key);
  }

  /** Deletes the key and everything kept about it, except its watchers. */
  private remove(key: string): void {
    this.values.delete(key);
    this.expires.delete(key);
    this.recency.delete(key);
    this.resized.add(key);
  }

  watch(watch: Watch, key: string): void {
    if (watch.keys.has(key)) return;
    watch.keys.set(key, this.isExpired(key));
    let watching = this.watchers.get(key);
    if (watching === undefined) this.watchers.set(key, (watching = new Set()));
    watching.add(watch);
  }

  unwatch(watch: Watch): void {
    for (const key of watch.keys.keys()) {
      const watching = this.watchers.get(key);
      watching?.delete(watch);
      if (watching?.size === 0) this.watchers.delete(key);
    }
    watch.keys.clear();
    watch.dirty = false;
  }

  /** True if EXEC must fail: a watched key changed, or expired after WATCH (Redis 7's rule). */
  watchFailed(watch: Watch): boolean {
    if (watch.dirty) return true;
    for (const [key, expiredAtWatch] of watch.keys) {
      if (!expiredAtWatch && this.isExpired(key)) return true;
    }
    return false;
  }

  /** Still stored but past its expiry time, without deleting it. */
  private isExpired(key: string): boolean {
    const expiresAt = this.expires.get(key);
    return this.values.has(key) && expiresAt !== undefined && Date.now() > expiresAt;
  }

  /**
   * Active expiry, called 10 times a second by the server (Redis' default `hz`). Like Redis, it
   * checks keys with a TTL 20 at a time and keeps going while more than a quarter of them had
   * expired, so a burst of expired keys is cleared quickly, within a time budget so commands are
   * never held up for long. Returns how many keys it deleted.
   */
  activeExpireCycle(budgetMs = 25): number {
    if (this.replica) return 0;
    const start = Date.now();
    let total = 0;
    for (;;) {
      const { checked, deleted } = this.sweep(20);
      total += deleted;
      if (deleted <= checked / 4 || Date.now() - start >= budgetMs) return total;
    }
  }

  /** Checks up to `limit` keys that have a TTL, continuing from the last call. */
  private sweep(limit: number): { checked: number; deleted: number } {
    const now = Date.now();
    const toCheck = Math.min(limit, this.expires.size);
    let deleted = 0;
    for (let checked = 0; checked < toCheck; checked++) {
      let next = this.cursor.next();
      if (next.done) {
        // Reached the end: start a new pass over the keys that have a TTL.
        this.cursor = this.expires.entries();
        next = this.cursor.next();
        if (next.done) break;
      }
      const [key, expiresAt] = next.value;
      if (now > expiresAt) {
        this.expire(key);
        deleted++;
      }
    }
    return { checked: toCheck, deleted };
  }

  private expire(key: string): void {
    this.remove(key);
    this.expiredKeys++;
    this.onExpire?.(key);
    // Like Redis: deleting a key that had already expired when it was watched changes nothing
    // for that watcher; for anyone who watched it alive, it is a change.
    for (const watch of this.watchers.get(key) ?? []) {
      if (watch.keys.get(key)) watch.keys.set(key, false);
      else watch.dirty = true;
    }
  }

  /** Removes every key, as a replica does before loading a full copy from its primary. */
  clear(): void {
    this.values.clear();
    this.expires.clear();
    this.recency.clear();
    this.sizes.clear();
    this.resized.clear();
    this.used = 0;
    this.cursor = this.expires.entries();
    for (const watching of this.watchers.values()) for (const watch of watching) watch.dirty = true;
  }

  /** Every key with its value and expiry time, expired ones included, without changing anything. */
  *entries(): Generator<[key: string, value: unknown, expiresAt: number | undefined]> {
    for (const [key, value] of this.values) yield [key, value, this.expires.get(key)];
  }
}

function first<T>(items: Iterable<T>): T | undefined {
  for (const item of items) return item;
  return undefined;
}

/**
 * One of `count` items, chosen uniformly.
 * shortcut: walks to a random position, O(keys) per evicted key; keep the keys in an array (or
 * sample, as Redis does) if random eviction gets slow with many keys.
 */
function pickRandom<T>(items: Iterable<T>, count: number): T | undefined {
  let skip = Math.floor(Math.random() * count);
  for (const item of items) if (skip-- === 0) return item;
  return undefined;
}
