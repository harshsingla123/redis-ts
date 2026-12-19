import { describe, expect, it } from 'vitest';
import {
  RespParser,
  RespProtocolError,
  array,
  bulk,
  encode,
  error,
  integer,
  simple,
  type RespValue,
} from '../../src/protocol/resp.js';

const parseAll = (input: string | Buffer): RespValue[] =>
  new RespParser().feed(typeof input === 'string' ? Buffer.from(input) : input);

describe('RespParser: single values', () => {
  it('parses a simple string', () => {
    expect(parseAll('+OK\r\n')).toEqual([simple('OK')]);
  });

  it('parses an error', () => {
    expect(parseAll('-ERR bad thing\r\n')).toEqual([error('ERR bad thing')]);
  });

  it('parses integers, including negative', () => {
    expect(parseAll(':42\r\n:-7\r\n')).toEqual([integer(42), integer(-7)]);
  });

  it('parses 64-bit integers past the JS safe range as bigint, and refuses wider ones', () => {
    expect(parseAll(':9223372036854775807\r\n:-9223372036854775808\r\n')).toEqual([
      integer(9223372036854775807n),
      integer(-9223372036854775808n),
    ]);
    expect(() => parseAll(':9223372036854775808\r\n')).toThrow(RespProtocolError);
  });

  it('parses a bulk string', () => {
    expect(parseAll('$5\r\nhello\r\n')).toEqual([bulk('hello')]);
  });

  it('parses an empty bulk string and a null bulk string', () => {
    expect(parseAll('$0\r\n\r\n$-1\r\n')).toEqual([bulk(''), bulk(null)]);
  });

  it('parses an array of bulk strings (how clients send commands)', () => {
    expect(parseAll('*2\r\n$4\r\nECHO\r\n$2\r\nhi\r\n')).toEqual([
      array([bulk('ECHO'), bulk('hi')]),
    ]);
  });

  it('parses empty, null and nested arrays', () => {
    expect(parseAll('*0\r\n*-1\r\n*2\r\n*1\r\n:1\r\n+x\r\n')).toEqual([
      array([]),
      array(null),
      array([array([integer(1)]), simple('x')]),
    ]);
  });
});

describe('RespParser: streaming (the TCP byte-stream problem)', () => {
  const command = Buffer.from('*2\r\n$4\r\nECHO\r\n$5\r\nhello\r\n');

  it('returns nothing until a frame is complete', () => {
    const parser = new RespParser();
    expect(parser.feed(command.subarray(0, 10))).toEqual([]);
    expect(parser.pending).toBe(10);
    expect(parser.feed(command.subarray(10))).toEqual([array([bulk('ECHO'), bulk('hello')])]);
    expect(parser.pending).toBe(0);
  });

  it('handles a command arriving one byte at a time', () => {
    const parser = new RespParser();
    const results: RespValue[] = [];
    for (const byte of command) results.push(...parser.feed(Buffer.from([byte])));
    expect(results).toEqual([array([bulk('ECHO'), bulk('hello')])]);
  });

  it('handles every possible split point', () => {
    for (let split = 1; split < command.length; split++) {
      const parser = new RespParser();
      const results = [
        ...parser.feed(command.subarray(0, split)),
        ...parser.feed(command.subarray(split)),
      ];
      expect(results, `split at byte ${split}`).toEqual([array([bulk('ECHO'), bulk('hello')])]);
    }
  });

  it('returns several frames from one chunk (pipelining)', () => {
    const three = Buffer.concat([command, command, command]);
    expect(parseAll(three)).toHaveLength(3);
  });

  it('keeps a trailing partial frame for the next chunk', () => {
    const parser = new RespParser();
    const chunk = Buffer.concat([command, command.subarray(0, 7)]);
    expect(parser.feed(chunk)).toHaveLength(1);
    expect(parser.feed(command.subarray(7))).toHaveLength(1);
  });
});

describe('RespParser: binary safety', () => {
  it('keeps \\r\\n and zero bytes inside a bulk string', () => {
    const data = Buffer.from([0x61, 0x0d, 0x0a, 0x00, 0x62]); // "a\r\n\0b"
    const input = Buffer.concat([Buffer.from('$5\r\n'), data, Buffer.from('\r\n')]);
    expect(parseAll(input)).toEqual([bulk(data)]);
  });
});

describe('RespParser: inline commands (telnet / nc)', () => {
  it('splits an inline command on spaces', () => {
    expect(parseAll('ECHO  hello\r\n')).toEqual([array([bulk('ECHO'), bulk('hello')])]);
  });

  it('accepts a bare \\n line ending', () => {
    expect(parseAll('PING\n')).toEqual([array([bulk('PING')])]);
  });

  it('turns an empty line into an empty array', () => {
    expect(parseAll('\r\n')).toEqual([array([])]);
  });
});

describe('RespParser: malformed input', () => {
  it('rejects a non-numeric bulk length', () => {
    expect(() => parseAll('$abc\r\n')).toThrow(RespProtocolError);
  });

  it('rejects a negative bulk length other than -1', () => {
    expect(() => parseAll('$-2\r\n')).toThrow(RespProtocolError);
  });

  it('rejects a bulk string whose data is longer than its length says', () => {
    expect(() => parseAll('$2\r\nhello\r\n')).toThrow(RespProtocolError);
  });

  it('rejects a bad array length', () => {
    expect(() => parseAll('*x\r\n')).toThrow(RespProtocolError);
  });
});

describe('encode', () => {
  it('encodes every type', () => {
    expect(encode(simple('OK')).toString()).toBe('+OK\r\n');
    expect(encode(error('ERR nope')).toString()).toBe('-ERR nope\r\n');
    expect(encode(integer(-3)).toString()).toBe(':-3\r\n');
    expect(encode(bulk('hi')).toString()).toBe('$2\r\nhi\r\n');
    expect(encode(bulk(null)).toString()).toBe('$-1\r\n');
    expect(encode(array(null)).toString()).toBe('*-1\r\n');
    expect(encode(array([bulk('a'), integer(1)])).toString()).toBe('*2\r\n$1\r\na\r\n:1\r\n');
  });

  it('never lets CR or LF break a simple string or error', () => {
    expect(encode(simple('a\r\nb')).toString()).toBe('+a  b\r\n');
  });

  it('round-trips through the parser', () => {
    const value = array([simple('OK'), integer(5), bulk('x\r\ny'), bulk(null), array([])]);
    expect(parseAll(encode(value))).toEqual([value]);
  });
});
