import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../../src/commands/index.js';
import { NULL_BULK, OK, array, bulk, error, integer, simple } from '../../src/protocol/resp.js';
import { Keyspace } from '../../src/store/keyspace.js';

let db: Keyspace;
beforeEach(() => {
  db = new Keyspace();
});

const run = (...args: string[]) =>
  dispatch(
    args.map((a) => Buffer.from(a)),
    db,
  );

describe('PING', () => {
  it('replies PONG', () => {
    expect(run('PING')).toEqual(simple('PONG'));
  });

  it('echoes its argument as a bulk string', () => {
    expect(run('PING', 'hello')).toEqual(bulk('hello'));
  });

  it('rejects more than one argument', () => {
    expect(run('PING', 'a', 'b')).toEqual(
      error("ERR wrong number of arguments for 'ping' command"),
    );
  });

  it('is case-insensitive', () => {
    expect(run('pInG')).toEqual(simple('PONG'));
  });
});

describe('ECHO', () => {
  it('returns its argument', () => {
    expect(run('ECHO', 'hi there')).toEqual(bulk('hi there'));
  });

  it('checks arity', () => {
    expect(run('ECHO')).toEqual(error("ERR wrong number of arguments for 'echo' command"));
    expect(run('ECHO', 'a', 'b')).toEqual(
      error("ERR wrong number of arguments for 'echo' command"),
    );
  });
});

describe('unknown commands', () => {
  it('uses the same error text as Redis', () => {
    expect(run('NOPE', 'x', 'y')).toEqual(
      error("ERR unknown command 'NOPE', with args beginning with: 'x' 'y' "),
    );
    expect(run('nope')).toEqual(error("ERR unknown command 'nope', with args beginning with: "));
  });
});

describe('GET and SET', () => {
  it('stores and returns a value', () => {
    expect(run('GET', 'k')).toEqual(NULL_BULK);
    expect(run('SET', 'k', 'v')).toEqual(OK);
    expect(run('GET', 'k')).toEqual(bulk('v'));
    expect(run('SET', 'k', 'v2')).toEqual(OK);
    expect(run('GET', 'k')).toEqual(bulk('v2'));
  });

  it('keeps binary keys and values intact', () => {
    const k = Buffer.from([0xff, 0x00, 0xc3]);
    const v = Buffer.from([0x00, 0xfe, 0x0d, 0x0a]);
    expect(dispatch([Buffer.from('SET'), k, v], db)).toEqual(OK);
    expect(dispatch([Buffer.from('GET'), k], db)).toEqual(bulk(v));
    expect(dispatch([Buffer.from('GET'), Buffer.from([0xff, 0x00, 0xc4])], db)).toEqual(NULL_BULK);
  });

  it('NX sets only a missing key, XX only an existing one', () => {
    expect(run('SET', 'k', 'a', 'XX')).toEqual(NULL_BULK);
    expect(run('SET', 'k', 'a', 'nx')).toEqual(OK);
    expect(run('SET', 'k', 'b', 'NX')).toEqual(NULL_BULK);
    expect(run('SET', 'k', 'c', 'XX')).toEqual(OK);
    expect(run('GET', 'k')).toEqual(bulk('c'));
  });

  it('rejects bad options like Redis', () => {
    const syntax = error('ERR syntax error');
    expect(run('SET', 'k', 'v', 'NX', 'XX')).toEqual(syntax);
    expect(run('SET', 'k', 'v', 'EX', '1', 'PX', '1')).toEqual(syntax);
    expect(run('SET', 'k', 'v', 'EX')).toEqual(syntax);
    expect(run('SET', 'k', 'v', 'BOGUS')).toEqual(syntax);
    expect(run('SET', 'k', 'v', 'EX', 'ten')).toEqual(
      error('ERR value is not an integer or out of range'),
    );
    expect(run('SET', 'k', 'v', 'EX', '0')).toEqual(
      error("ERR invalid expire time in 'set' command"),
    );
    expect(run('SET', 'k', 'v', 'PX', '-5')).toEqual(
      error("ERR invalid expire time in 'set' command"),
    );
    expect(run('SET', 'k', 'v', 'EX', '9223372036854775807')).toEqual(
      error("ERR invalid expire time in 'set' command"),
    );
    expect(run('GET', 'k')).toEqual(NULL_BULK); // nothing was stored by the failed calls
  });
});

describe('expiry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('EX and PX expire the key once the time has passed', () => {
    run('SET', 'a', '1', 'EX', '2');
    run('SET', 'b', '1', 'PX', '100');
    vi.advanceTimersByTime(100);
    expect(run('EXISTS', 'b')).toEqual(integer(1)); // Redis expires only after the exact moment
    vi.advanceTimersByTime(1);
    expect(run('GET', 'b')).toEqual(NULL_BULK);
    expect(run('GET', 'a')).toEqual(bulk('1'));
    vi.advanceTimersByTime(2000);
    expect(run('GET', 'a')).toEqual(NULL_BULK);
  });

  it('a plain SET clears the TTL, INCR keeps it', () => {
    run('SET', 'a', '1', 'PX', '100');
    run('SET', 'a', '2');
    run('SET', 'n', '1', 'PX', '100');
    run('INCR', 'n');
    vi.advanceTimersByTime(101);
    expect(run('GET', 'a')).toEqual(bulk('2'));
    expect(run('GET', 'n')).toEqual(NULL_BULK);
  });

  it('treats an expired key as missing for NX, XX, DEL and EXISTS', () => {
    run('SET', 'k', 'v', 'PX', '10');
    vi.advanceTimersByTime(11);
    expect(run('SET', 'k', 'x', 'XX')).toEqual(NULL_BULK);
    expect(run('EXISTS', 'k')).toEqual(integer(0));
    expect(run('DEL', 'k')).toEqual(integer(0));
    expect(run('SET', 'k', 'w', 'NX')).toEqual(OK);
  });
});

describe('INCR', () => {
  it('starts a missing key at 0 and counts up', () => {
    expect(run('INCR', 'n')).toEqual(integer(1n));
    expect(run('INCR', 'n')).toEqual(integer(2n));
    expect(run('GET', 'n')).toEqual(bulk('2'));
    run('SET', 'm', '-1');
    expect(run('INCR', 'm')).toEqual(integer(0n));
  });

  it('rejects values that are not strict 64-bit integers', () => {
    const notInt = error('ERR value is not an integer or out of range');
    for (const v of ['abc', '1.5', ' 1', '+1', '01', '-0', '', '9223372036854775808']) {
      run('SET', 'n', v);
      expect(run('INCR', 'n'), JSON.stringify(v)).toEqual(notInt);
    }
  });

  it('works up to the 64-bit limit, then refuses to overflow', () => {
    run('SET', 'n', '9223372036854775806');
    expect(run('INCR', 'n')).toEqual(integer(9223372036854775807n));
    expect(run('INCR', 'n')).toEqual(error('ERR increment or decrement would overflow'));
    expect(run('GET', 'n')).toEqual(bulk('9223372036854775807'));
  });
});

describe('DEL and EXISTS', () => {
  it('count keys, repeated EXISTS keys counted each time', () => {
    run('SET', 'a', '1');
    run('SET', 'b', '1');
    expect(run('EXISTS', 'a', 'a', 'b', 'c')).toEqual(integer(3));
    expect(run('DEL', 'a', 'c', 'a')).toEqual(integer(1));
    expect(run('EXISTS', 'a')).toEqual(integer(0));
  });

  it('check arity', () => {
    expect(run('DEL')).toEqual(error("ERR wrong number of arguments for 'del' command"));
    expect(run('EXISTS')).toEqual(error("ERR wrong number of arguments for 'exists' command"));
  });
});

const bulks = (...items: string[]) => array(items.map((s) => bulk(s)));

describe('lists', () => {
  it('LPUSH adds to the head in argument order, RPUSH to the tail', () => {
    expect(run('LPUSH', 'l', 'a', 'b', 'c')).toEqual(integer(3));
    expect(run('RPUSH', 'l', 'x', 'y')).toEqual(integer(5));
    expect(run('LRANGE', 'l', '0', '-1')).toEqual(bulks('c', 'b', 'a', 'x', 'y'));
    expect(run('LLEN', 'l')).toEqual(integer(5));
  });

  it('LRANGE handles negative and out-of-range indexes like Redis', () => {
    run('RPUSH', 'l', 'a', 'b', 'c');
    expect(run('LRANGE', 'l', '-2', '-1')).toEqual(bulks('b', 'c'));
    expect(run('LRANGE', 'l', '-100', '1')).toEqual(bulks('a', 'b'));
    expect(run('LRANGE', 'l', '1', '100')).toEqual(bulks('b', 'c'));
    expect(run('LRANGE', 'l', '0', '-5')).toEqual(bulks()); // stop before the first element
    expect(run('LRANGE', 'l', '2', '1')).toEqual(bulks());
    expect(run('LRANGE', 'l', '5', '10')).toEqual(bulks());
    expect(run('LRANGE', 'missing', '0', '-1')).toEqual(bulks());
    expect(run('LRANGE', 'l', 'a', '1')).toEqual(
      error('ERR value is not an integer or out of range'),
    );
  });

  it('LPOP and RPOP take one element or a count, and delete the emptied key', () => {
    run('RPUSH', 'l', 'a', 'b', 'c', 'd');
    expect(run('LPOP', 'l')).toEqual(bulk('a'));
    expect(run('RPOP', 'l')).toEqual(bulk('d'));
    expect(run('LPOP', 'l', '0')).toEqual(bulks());
    expect(run('RPOP', 'l', '5')).toEqual(bulks('c', 'b'));
    expect(run('EXISTS', 'l')).toEqual(integer(0));
    expect(run('LPOP', 'l')).toEqual(NULL_BULK);
    expect(run('LPOP', 'l', '2')).toEqual(array(null));
  });

  it('LPOP rejects a bad count and extra arguments', () => {
    const outOfRange = error('ERR value is out of range, must be positive');
    expect(run('LPOP', 'l', '-1')).toEqual(outOfRange);
    expect(run('LPOP', 'l', 'x')).toEqual(outOfRange);
    expect(run('RPOP', 'l', '1', '2')).toEqual(
      error("ERR wrong number of arguments for 'rpop' command"),
    );
  });

  it('LPUSH copes with a very long argument list', () => {
    const items = Array.from({ length: 200_000 }, (_, i) => String(i));
    const argv = ['LPUSH', 'l', ...items].map((a) => Buffer.from(a));
    expect(dispatch(argv, db)).toEqual(integer(200_000));
    expect(run('LRANGE', 'l', '0', '1')).toEqual(bulks('199999', '199998'));
  });
});

describe('hashes', () => {
  it('HSET counts only new fields and HGET reads them back', () => {
    expect(run('HSET', 'h', 'a', '1', 'b', '2')).toEqual(integer(2));
    expect(run('HSET', 'h', 'a', '9', 'c', '3')).toEqual(integer(1));
    expect(run('HGET', 'h', 'a')).toEqual(bulk('9'));
    expect(run('HGET', 'h', 'zz')).toEqual(NULL_BULK);
    expect(run('HGET', 'missing', 'a')).toEqual(NULL_BULK);
    expect(run('HLEN', 'h')).toEqual(integer(3));
    expect(run('HEXISTS', 'h', 'b')).toEqual(integer(1));
    expect(run('HEXISTS', 'h', 'zz')).toEqual(integer(0));
    expect(run('HGETALL', 'h')).toEqual(bulks('a', '9', 'b', '2', 'c', '3'));
    expect(run('HGETALL', 'missing')).toEqual(bulks());
  });

  it('HSET needs a value for every field', () => {
    expect(run('HSET', 'h', 'a', '1', 'b')).toEqual(
      error("ERR wrong number of arguments for 'hset' command"),
    );
    expect(run('EXISTS', 'h')).toEqual(integer(0));
  });

  it('HDEL counts removed fields and deletes the emptied key', () => {
    run('HSET', 'h', 'a', '1', 'b', '2');
    expect(run('HDEL', 'h', 'a', 'zz', 'a')).toEqual(integer(1));
    expect(run('HDEL', 'h', 'b')).toEqual(integer(1));
    expect(run('EXISTS', 'h')).toEqual(integer(0));
    expect(run('HDEL', 'h', 'b')).toEqual(integer(0));
  });

  it('keeps binary fields intact', () => {
    const field = Buffer.from([0xff, 0x00]);
    dispatch([Buffer.from('HSET'), Buffer.from('h'), field, Buffer.from('v')], db);
    expect(run('HGETALL', 'h')).toEqual(array([bulk(field), bulk('v')]));
  });
});

describe('sets', () => {
  it('SADD and SREM count only real changes', () => {
    expect(run('SADD', 's', 'a', 'b', 'a')).toEqual(integer(2));
    expect(run('SADD', 's', 'b', 'c')).toEqual(integer(1));
    expect(run('SCARD', 's')).toEqual(integer(3));
    expect(run('SISMEMBER', 's', 'c')).toEqual(integer(1));
    expect(run('SISMEMBER', 's', 'z')).toEqual(integer(0));
    expect(run('SMEMBERS', 's')).toEqual(bulks('a', 'b', 'c'));
    expect(run('SREM', 's', 'a', 'z')).toEqual(integer(1));
    expect(run('SREM', 'missing', 'a')).toEqual(integer(0));
  });

  it('deletes the emptied key', () => {
    run('SADD', 's', 'a');
    run('SREM', 's', 'a');
    expect(run('EXISTS', 's')).toEqual(integer(0));
    expect(run('SMEMBERS', 's')).toEqual(bulks());
    expect(run('SCARD', 's')).toEqual(integer(0));
  });
});

describe('WRONGTYPE', () => {
  const wrongType = error('WRONGTYPE Operation against a key holding the wrong kind of value');

  it('refuses commands of one type on a key of another', () => {
    run('SET', 'str', 'v');
    run('RPUSH', 'list', 'a');
    run('HSET', 'hash', 'f', 'v');
    run('SADD', 'set', 'm');
    expect(run('GET', 'list')).toEqual(wrongType);
    expect(run('INCR', 'hash')).toEqual(wrongType);
    expect(run('LPUSH', 'str', 'x')).toEqual(wrongType);
    expect(run('LRANGE', 'set', '0', '-1')).toEqual(wrongType);
    expect(run('HGET', 'list', 'f')).toEqual(wrongType);
    expect(run('SADD', 'hash', 'x')).toEqual(wrongType);
    expect(run('LRANGE', 'list', '0', '-1')).toEqual(bulks('a')); // nothing was changed
  });

  it('SET, DEL and EXISTS work on any type', () => {
    run('RPUSH', 'k', 'a');
    expect(run('EXISTS', 'k')).toEqual(integer(1));
    expect(run('SET', 'k', 'v')).toEqual(OK);
    expect(run('GET', 'k')).toEqual(bulk('v'));
    run('SADD', 's', 'm');
    expect(run('DEL', 's')).toEqual(integer(1));
  });
});
