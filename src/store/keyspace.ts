/**
 * The keyspace: maps keys to values and tracks expiry.
 */
export class Keyspace {
  get(_key: string): unknown {
    // TODO: return the value, or undefined if missing or expired (lazy expiry).
    throw new Error('Not implemented');
  }

  set(_key: string, _value: unknown): void {
    // TODO
    throw new Error('Not implemented');
  }

  delete(_key: string): boolean {
    // TODO
    throw new Error('Not implemented');
  }

  setExpiry(_key: string, _expiresAtMs: number): boolean {
    // TODO: store an absolute expiry time; also plan for active expiry sampling.
    throw new Error('Not implemented');
  }
}
