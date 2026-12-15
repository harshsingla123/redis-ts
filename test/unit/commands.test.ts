import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../../src/commands/index.js';
import { NULL_BULK, OK, bulk, error, integer, simple } from '../../src/protocol/resp.js';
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
