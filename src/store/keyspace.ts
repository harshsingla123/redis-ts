/**
 * The keyspace: maps keys to values and tracks expiry.
 *
 * Keys are binary-safe in Redis, so callers turn key bytes into strings with `latin1`, which maps
 * every byte to one character and back without loss.
 *
 * Expiry works in two ways, as in Redis. Lazy: a key is checked whenever a command touches it.
 * Active: `activeExpireCycle` sweeps keys that have a TTL in the background, so expired keys
 * nobody reads again still free their memory.
 */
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
  /** Called when an expired key is deleted, so the deletion can be sent to replicas and the AOF. */
  onExpire: ((key: string) => void) | undefined;
  /** Where the active sweep stopped, so each call carries on instead of rechecking the same keys. */
  private cursor: Iterator<[string, number]> = this.expires.entries();

  /** Number of keys, counting expired ones not removed yet (same as Redis' DBSIZE). */
  get size(): number {
    return this.values.size;
  }

  /** Returns the value, or undefined if the key is missing or has expired. */
  get(key: string): unknown {
    const expiresAt = this.expires.get(key);
    // Same rule as Redis: a key is expired once the clock has passed its expiry time.
    if (expiresAt !== undefined && !this.loading && Date.now() > expiresAt) {
      if (!this.replica) this.expire(key);
      return undefined;
    }
    return this.values.get(key);
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  /** Stores a value. Its old expiry is dropped, unless keepTtl is set (as INCR does). */
  set(key: string, value: unknown, keepTtl = false): void {
    if (!keepTtl) this.expires.delete(key);
    this.values.set(key, value);
  }

  /** Returns true if the key existed (and had not expired). */
  delete(key: string): boolean {
    const existed = this.has(key);
    this.values.delete(key);
    this.expires.delete(key);
    return existed;
  }

  /** Sets an absolute expiry time in Unix milliseconds. Returns false if the key does not exist. */
  setExpiry(key: string, expiresAtMs: number): boolean {
    if (!this.has(key)) return false;
    this.expires.set(key, expiresAtMs);
    return true;
  }

  /** The key's expiry time in Unix milliseconds, or undefined if it is missing or has none. */
  getExpiry(key: string): number | undefined {
    return this.has(key) ? this.expires.get(key) : undefined;
  }

  /** Removes the key's expiry. Returns true if it had one. */
  persist(key: string): boolean {
    return this.has(key) && this.expires.delete(key);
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
    this.values.delete(key);
    this.expires.delete(key);
    this.onExpire?.(key);
  }

  /** Removes every key, as a replica does before loading a full copy from its primary. */
  clear(): void {
    this.values.clear();
    this.expires.clear();
    this.cursor = this.expires.entries();
  }

  /** Every key with its value and expiry time, expired ones included, without changing anything. */
  *entries(): Generator<[key: string, value: unknown, expiresAt: number | undefined]> {
    for (const [key, value] of this.values) yield [key, value, this.expires.get(key)];
  }
}
