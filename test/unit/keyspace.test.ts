import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Keyspace } from '../../src/store/keyspace.js';

describe('active expiry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('frees expired keys that are never read, and only those', () => {
    const db = new Keyspace();
    for (let i = 0; i < 1000; i++) {
      db.set(`temp${i}`, 'v');
      db.setExpiry(`temp${i}`, Date.now() + 10);
      db.set(`keep${i}`, 'v');
      if (i % 2 === 0) db.setExpiry(`keep${i}`, Date.now() + 60_000);
    }
    expect(db.activeExpireCycle()).toBe(0); // nothing has expired yet
    vi.advanceTimersByTime(11);

    // Mostly expired keys: one cycle keeps sweeping until they are all gone.
    expect(db.activeExpireCycle()).toBe(1000);
    expect(db.size).toBe(1000);
    expect(db.has('keep0')).toBe(true);
    expect(db.getExpiry('keep0')).toBe(Date.now() - 11 + 60_000);
  });

  it('carries on from where the last cycle stopped', () => {
    const db = new Keyspace();
    for (let i = 0; i < 100; i++) {
      db.set(`k${i}`, 'v');
      // One key in five expires soon: few enough that each cycle stops after one batch of 20.
      db.setExpiry(`k${i}`, Date.now() + (i % 5 === 0 ? 10 : 60_000));
    }
    vi.advanceTimersByTime(11);
    let deleted = 0;
    for (let cycle = 0; cycle < 5; cycle++) deleted += db.activeExpireCycle();
    expect(deleted).toBe(20);
    expect(db.size).toBe(80);
  });

  it('does nothing on an empty keyspace', () => {
    expect(new Keyspace().activeExpireCycle()).toBe(0);
  });
});

describe('expiry helpers', () => {
  it('persist removes a TTL and reports whether there was one', () => {
    const db = new Keyspace();
    db.set('a', 'v');
    expect(db.persist('a')).toBe(false);
    db.setExpiry('a', Date.now() + 1000);
    expect(db.persist('a')).toBe(true);
    expect(db.getExpiry('a')).toBeUndefined();
    expect(db.persist('missing')).toBe(false);
  });
});
