import { describe, expect, it } from 'vitest';
import { dispatch } from '../../src/commands/index.js';
import { Backlog } from '../../src/replication/backlog.js';
import { snapshot } from '../../src/replication/snapshot.js';
import { Keyspace } from '../../src/store/keyspace.js';
import { show } from '../diff/harness.js';

describe('replication backlog', () => {
  it('holds the last `size` bytes of the stream, whatever the write sizes', () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (const size of [1, 7, 64, 1000]) {
      const backlog = new Backlog(size);
      let stream = Buffer.alloc(0);
      for (let i = 0; i < 300; i++) {
        const chunk = Buffer.from(Array.from({ length: rand(size * 2 + 2) }, () => rand(256)));
        backlog.append(chunk);
        stream = Buffer.concat([stream, chunk]);
        const held = Math.min(size, stream.length);
        expect(backlog.offset).toBe(stream.length);
        expect(backlog.firstOffset).toBe(stream.length - held + 1);
        // Any start offset that is still held gives exactly the rest of the stream.
        const from = backlog.firstOffset + rand(held + 1);
        expect(backlog.since(from)).toEqual(stream.subarray(from - 1));
      }
      expect(backlog.since(backlog.firstOffset - 1)).toBeNull();
      expect(backlog.since(backlog.offset + 2)).toBeNull();
      expect(backlog.since(backlog.offset + 1)).toEqual(Buffer.alloc(0)); // up to date
    }
  });

  it('starts again at an offset after a full resync', () => {
    const backlog = new Backlog(16);
    backlog.append(Buffer.from('abcdef'));
    backlog.reset(1000);
    expect(backlog.since(1001)).toEqual(Buffer.alloc(0));
    expect(backlog.since(5)).toBeNull();
    backlog.append(Buffer.from('xyz'));
    expect(backlog.since(1001)).toEqual(Buffer.from('xyz'));
  });
});

describe('snapshot', () => {
  it('rebuilds every type, binary data and expiry times exactly', () => {
    const db = new Keyspace();
    const run = (target: Keyspace, ...args: (string | Buffer)[]) =>
      show(
        dispatch(
          args.map((a) => (Buffer.isBuffer(a) ? a : Buffer.from(a))),
          target,
        ),
      );
    run(db, 'SET', 's', Buffer.from([0, 255, 13, 10]));
    run(db, 'SET', 'ttl', 'v', 'PX', '123456');
    run(db, 'RPUSH', 'l', 'a', '', 'c');
    run(db, 'HSET', 'h', 'f', '1', Buffer.from([200]), Buffer.from([201]));
    run(db, 'SADD', 'set', 'x', 'y');
    run(db, 'ZADD', 'z', '1.5', 'a', '-inf', 'b', '0.1', 'c', '1e21', 'd');
    for (let i = 0; i < 2500; i++) run(db, 'RPUSH', 'big', String(i)); // more than one chunk

    const copy = new Keyspace();
    copy.loading = true;
    for (const argv of snapshot(db)) dispatch(argv, copy);
    copy.loading = false;

    const reads = [
      ['GET', 's'],
      ['GET', 'ttl'],
      ['LRANGE', 'l', '0', '-1'],
      ['HGETALL', 'h'],
      ['SMEMBERS', 'set'],
      ['ZRANGE', 'z', '0', '-1', 'WITHSCORES'],
      ['LRANGE', 'big', '0', '-1'],
      ['DBSIZE'],
    ];
    for (const args of reads) expect(run(copy, ...args), args.join(' ')).toEqual(run(db, ...args));
    expect(copy.getExpiry('ttl')).toBe(db.getExpiry('ttl'));
  });
});

describe('keyspace on a replica', () => {
  it('hides expired keys without deleting them; only a primary deletes and reports them', () => {
    const replica = new Keyspace();
    replica.replica = true;
    replica.set('k', Buffer.from('v'));
    replica.setExpiry('k', Date.now() - 1);
    expect(replica.get('k')).toBeUndefined();
    expect(replica.activeExpireCycle()).toBe(0);
    expect(replica.size).toBe(1); // still there, until the primary's DEL arrives

    const primary = new Keyspace();
    const expired: string[] = [];
    primary.onExpire = (key) => expired.push(key);
    for (const key of ['a', 'b']) {
      primary.set(key, Buffer.from('v'));
      primary.setExpiry(key, Date.now() - 1);
    }
    expect(primary.get('a')).toBeUndefined(); // lazy
    primary.activeExpireCycle(); // active
    expect(expired).toEqual(['a', 'b']);
    expect(primary.size).toBe(0);
  });
});
