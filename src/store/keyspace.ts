/**
 * The keyspace: maps keys to values and tracks expiry.
 *
 * Keys are binary-safe in Redis, so callers turn key bytes into strings with `latin1`, which maps
 * every byte to one character and back without loss.
 *
 * shortcut: lazy expiry only (a key is removed when it is next touched), so expired keys that are
 * never read again stay in memory; add active expiry sampling with the "Key expiry" milestone.
 */
export class Keyspace {
  private readonly values = new Map<string, unknown>();
  /** Absolute expiry times in Unix milliseconds, only for keys that have one. */
  private readonly expires = new Map<string, number>();

  /** Returns the value, or undefined if the key is missing or has expired. */
  get(key: string): unknown {
    const expiresAt = this.expires.get(key);
    // Same rule as Redis: a key is expired once the clock has passed its expiry time.
    if (expiresAt !== undefined && Date.now() > expiresAt) {
      this.values.delete(key);
      this.expires.delete(key);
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
}
