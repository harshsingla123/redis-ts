import { describe, expect, it } from 'vitest';
import { dispatch } from '../../src/commands/index.js';
import { bulk, error, simple } from '../../src/protocol/resp.js';

const run = (...args: string[]) => dispatch(args.map((a) => Buffer.from(a)));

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
