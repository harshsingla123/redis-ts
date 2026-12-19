import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aofEntries, dispatch } from '../../src/commands/index.js';
import { AofCorruptError, AppendOnlyFile, replayAof } from '../../src/persistence/aof.js';
import { NULL_BULK, OK, array, bulk, integer, type RespValue } from '../../src/protocol/resp.js';
import { Keyspace } from '../../src/store/keyspace.js';

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redis-ts-aof-'));
  file = path.join(dir, 'appendonly.aof');
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A server's life in miniature: load the file, then run commands and log them as the server does. */
function start() {
  const db = new Keyspace();
  db.loading = true;
  const loaded = replayAof(file, (argv) => dispatch(argv, db));
  db.loading = false;
  const aof = new AppendOnlyFile(file, 'always');
  const run = (...args: string[]): RespValue => {
    const argv = args.map((a) => Buffer.from(a));
    const reply = dispatch(argv, db);
    aof.append(aofEntries(argv, reply, db));
    return reply;
  };
  return { run, loaded, stop: () => aof.close() };
}

const bulks = (...items: string[]) => array(items.map((s) => bulk(s)));

describe('append-only file', () => {
  it('rebuilds every data type after a restart', () => {
    const first = start();
    first.run('SET', 'name', 'redis-ts');
    first.run('INCR', 'visits');
    first.run('INCR', 'visits');
    first.run('RPUSH', 'queue', 'a', 'b', 'c');
    first.run('LPOP', 'queue');
    first.run('HSET', 'user', 'name', 'Asha', 'city', 'Pune');
    first.run('HDEL', 'user', 'city');
    first.run('SADD', 'tags', 'x', 'y');
    first.run('ZADD', 'board', '50', 'ann', '75', 'bob');
    first.run('ZINCRBY', 'board', '30', 'ann');
    first.run('SET', 'gone', 'v');
    first.run('DEL', 'gone');
    first.run('GET', 'name'); // reads are not logged
    first.stop();

    const second = start();
    expect(second.loaded.commands).toBe(12);
    expect(second.run('GET', 'name')).toEqual(bulk('redis-ts'));
    expect(second.run('GET', 'visits')).toEqual(bulk('2'));
    expect(second.run('LRANGE', 'queue', '0', '-1')).toEqual(bulks('b', 'c'));
    expect(second.run('HGETALL', 'user')).toEqual(bulks('name', 'Asha'));
    expect(second.run('SMEMBERS', 'tags')).toEqual(bulks('x', 'y'));
    expect(second.run('ZRANGE', 'board', '0', '-1', 'WITHSCORES')).toEqual(
      bulks('bob', '75', 'ann', '80'),
    );
    expect(second.run('EXISTS', 'gone')).toEqual(integer(0));
    second.stop();
  });

  it('logs nothing for writes that changed nothing', () => {
    const first = start();
    first.run('SET', 'k', 'v');
    first.run('SET', 'k', 'other', 'NX'); // not set
    first.run('LPOP', 'missing');
    first.run('INCR', 'k'); // error: not an integer
    first.run('EXPIRE', 'missing', '10');
    first.stop();
    expect(fs.readFileSync(file, 'latin1')).toBe('*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$1\r\nv\r\n');
  });

  it('stores expiry as an absolute time, so a restart does not reset the TTL', () => {
    vi.useFakeTimers();
    const first = start();
    first.run('SET', 'session', 'v', 'EX', '100');
    first.run('SET', 'short', 'v');
    first.run('PEXPIRE', 'short', '500');
    first.stop();
    const log = fs.readFileSync(file, 'latin1');
    expect(log).toContain(`PEXPIREAT\r\n$7\r\nsession\r\n$13\r\n${Date.now() + 100_000}\r\n`);
    expect(log).not.toContain('EX\r\n');

    vi.advanceTimersByTime(60_000); // the server is down for a minute
    const second = start();
    expect(second.run('TTL', 'session')).toEqual(integer(40));
    expect(second.run('GET', 'short')).toEqual(NULL_BULK); // expired while the server was down
    second.stop();
  });

  it('an EXPIRE that deleted the key is logged as DEL', () => {
    const first = start();
    first.run('SET', 'k', 'v');
    first.run('EXPIRE', 'k', '-1');
    first.stop();
    expect(fs.readFileSync(file, 'latin1')).toContain('*2\r\n$3\r\nDEL\r\n$1\r\nk\r\n');
    const second = start();
    expect(second.run('EXISTS', 'k')).toEqual(integer(0));
    second.stop();
  });

  it('pauses expiry during replay, so logged commands run against the same data', () => {
    vi.useFakeTimers();
    const first = start();
    first.run('SET', 'n', '5', 'PX', '1000');
    first.run('INCR', 'n'); // n was alive: 6, still expiring at the same time
    first.stop();

    vi.advanceTimersByTime(5_000);
    // Without the pause, INCR would replay on an already expired n and create n = 1 with no TTL.
    const second = start();
    expect(second.run('GET', 'n')).toEqual(NULL_BULK);
    expect(second.run('TTL', 'n')).toEqual(integer(-2));
    second.stop();
  });

  it('cuts off a half-written last command at any byte, and keeps going', () => {
    const first = start();
    first.run('SET', 'a', '1');
    first.run('RPUSH', 'l', 'x', 'y');
    first.stop();
    const good = fs.readFileSync(file);
    const last = Buffer.from('*3\r\n$3\r\nSET\r\n$1\r\nb\r\n$5\r\nhello\r\n');

    for (let cut = 1; cut < last.length; cut++) {
      fs.writeFileSync(file, Buffer.concat([good, last.subarray(0, cut)]));
      const db = new Keyspace();
      const result = replayAof(file, (argv) => dispatch(argv, db));
      expect(result, `cut at ${cut}`).toEqual({ commands: 2, truncatedBytes: cut });
      expect(fs.readFileSync(file)).toEqual(good); // the broken tail is gone
    }

    const after = start(); // new writes follow on cleanly
    after.run('SET', 'b', '2');
    after.stop();
    const again = start();
    expect(again.loaded).toEqual({ commands: 3, truncatedBytes: 0 });
    expect(again.run('GET', 'b')).toEqual(bulk('2'));
    expect(again.run('GET', 'a')).toEqual(bulk('1'));
    again.stop();
  });

  it('refuses to load a file damaged before its end', () => {
    const set = '*3\r\n$3\r\nSET\r\n$1\r\na\r\n$1\r\n1\r\n';
    for (const damaged of [`${set}garbage\r\n${set}`, `:1\r\n${set}`, `*1\r\n$4\r\nPINGxx${set}`]) {
      fs.writeFileSync(file, damaged);
      expect(() => replayAof(file, () => {})).toThrow(AofCorruptError);
    }
  });

  it('starts empty when there is no file yet', () => {
    const first = start();
    expect(first.loaded).toEqual({ commands: 0, truncatedBytes: 0 });
    expect(first.run('SET', 'k', 'v')).toEqual(OK);
    first.stop();
    expect(fs.existsSync(file)).toBe(true);
  });
});
