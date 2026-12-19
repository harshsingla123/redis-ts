import { describe, expect, it } from 'vitest';
import { Deque } from '../../src/datatypes/deque.js';
import { Keyspace, Watch } from '../../src/store/keyspace.js';
import { parseBytes, sizeOf, type EvictionPolicy } from '../../src/store/memory.js';

const value = (n: number) => Buffer.alloc(n, 'x');

/** A keyspace with keys a, b, c of equal size, and a limit that fits only two of them. */
function full(policy: EvictionPolicy) {
  const db = new Keyspace();
  db.policy = policy;
  const deleted: string[] = [];
  db.onExpire = (key) => deleted.push(key);
  for (const key of ['a', 'b', 'c']) db.set(key, value(100));
  db.maxmemory = sizeOf('a', value(100)) * 2;
  return { db, deleted };
}

describe('parseBytes', () => {
  it('reads sizes the way Redis config does', () => {
    expect(parseBytes('0')).toBe(0);
    expect(parseBytes('1500')).toBe(1500);
    expect(parseBytes('2k')).toBe(2000);
    expect(parseBytes('2KB')).toBe(2048);
    expect(parseBytes('100mb')).toBe(100 * 1024 * 1024);
    expect(parseBytes('1g')).toBe(1e9);
    for (const bad of ['', 'mb', '-1', '1.5mb', '10x']) expect(parseBytes(bad)).toBeNull();
  });
});

describe('memory accounting', () => {
  it('follows writes, in-place changes and deletes back to zero', () => {
    const db = new Keyspace();
    db.set('s', value(1000));
    const afterString = db.usedMemory;
    expect(afterString).toBe(sizeOf('s', value(1000)));

    const list = new Deque<Buffer>();
    db.set('l', list);
    for (let i = 0; i < 100; i++) {
      list.pushBack(value(50)); // as RPUSH does: changed in place, then touched
      db.touch('l');
    }
    expect(db.usedMemory).toBe(afterString + sizeOf('l', list));
    expect(sizeOf('l', list)).toBeGreaterThan(100 * 50);

    db.delete('s');
    db.delete('l');
    expect(db.usedMemory).toBe(0);
  });

  it('counts an expired key until it is deleted, and clear empties it', () => {
    const db = new Keyspace();
    db.set('k', value(10));
    db.setExpiry('k', Date.now() - 1);
    expect(db.usedMemory).toBeGreaterThan(0);
    db.get('k'); // lazy expiry deletes it
    expect(db.usedMemory).toBe(0);
    db.set('k', value(10));
    db.clear();
    expect(db.usedMemory).toBe(0);
  });
});

describe('eviction', () => {
  it('does nothing without a limit, and under noeviction reports failure', () => {
    expect(new Keyspace().evict()).toBe(true);
    const { db, deleted } = full('noeviction');
    expect(db.evict()).toBe(false);
    expect(deleted).toEqual([]);
    expect(db.size).toBe(3);
  });

  it('allkeys-lru deletes the least recently used key', () => {
    const { db, deleted } = full('allkeys-lru');
    db.get('a'); // a is now more recent than b and c
    expect(db.evict()).toBe(true);
    expect(deleted).toEqual(['b']);
    expect(db.evictedKeys).toBe(1);
    expect(db.usedMemory).toBeLessThanOrEqual(db.maxmemory);
  });

  it('volatile-lru only takes keys with a TTL, and fails when none is left', () => {
    const { db, deleted } = full('volatile-lru');
    db.setExpiry('c', Date.now() + 60_000);
    expect(db.evict()).toBe(true);
    expect(deleted).toEqual(['c']);

    db.set('d', value(100));
    expect(db.evict()).toBe(false);
    expect(deleted).toEqual(['c']);
  });

  it('volatile-ttl takes the key that expires soonest', () => {
    const { db, deleted } = full('volatile-ttl');
    db.setExpiry('a', Date.now() + 60_000);
    db.setExpiry('b', Date.now() + 1_000);
    expect(db.evict()).toBe(true);
    expect(deleted).toEqual(['b']);
  });

  it('the random policies get under the limit, volatile-random only from keys with a TTL', () => {
    const all = full('allkeys-random');
    expect(all.db.evict()).toBe(true);
    expect(all.deleted).toHaveLength(1);

    const volatile = full('volatile-random');
    volatile.db.setExpiry('b', Date.now() + 60_000);
    expect(volatile.db.evict()).toBe(true);
    expect(volatile.deleted).toEqual(['b']);
  });

  it('fails the transactions watching an evicted key', () => {
    const { db } = full('allkeys-lru');
    const watch = new Watch();
    db.watch(watch, 'a');
    db.evict();
    expect(db.watchFailed(watch)).toBe(true);
  });

  it('never evicts on a replica: its primary sends the DELs', () => {
    const { db, deleted } = full('allkeys-lru');
    db.replica = true;
    expect(db.evict()).toBe(true);
    expect(deleted).toEqual([]);
  });
});
