/**
 * RESP2 (REdis Serialization Protocol): streaming parser and encoder.
 * Spec: https://redis.io/docs/latest/develop/reference/protocol-spec/
 *
 * Every RESP value starts with a one-byte type marker and every line ends in "\r\n":
 *
 *   +OK\r\n                        simple string
 *   -ERR message\r\n               error
 *   :42\r\n                        integer
 *   $5\r\nhello\r\n                bulk string (length-prefixed, so binary safe)
 *   $-1\r\n                        null bulk string
 *   *2\r\n$4\r\nECHO\r\n$2\r\nhi\r\n   array of 2 bulk strings
 *
 * Clients such as redis-cli and ioredis send each command as an array of bulk strings.
 * Plain-text "inline" commands (`PING\r\n`, as typed in telnet or nc) are accepted too.
 */

export type RespValue =
  | { type: 'simple'; value: string }
  | { type: 'error'; value: string }
  | { type: 'integer'; value: number | bigint }
  | { type: 'bulk'; value: Buffer | null }
  | { type: 'array'; value: RespValue[] | null };

/** Thrown when the input is not valid RESP. The connection should be closed afterwards. */
export class RespProtocolError extends Error {
  override name = 'RespProtocolError';
}

// Limits that stop a bad client from making the server buffer unbounded data.
const MAX_BULK_LENGTH = 512 * 1024 * 1024; // same as Redis' default proto-max-bulk-len
const MAX_ARRAY_LENGTH = 1024 * 1024;
const MAX_INLINE_LENGTH = 64 * 1024; // same as Redis' PROTO_INLINE_MAX_SIZE
const MAX_DEPTH = 32; // arrays in arrays: parsing recurses, so unlimited depth overflows the stack

const CR = 0x0d;
const LF = 0x0a;
const EMPTY = Buffer.alloc(0);

/** Result of parsing one value: the value and the offset just past it. `undefined` = need more bytes. */
type Parsed = { value: RespValue; next: number } | undefined;

/**
 * Streaming parser. TCP delivers a byte stream, not messages: one `data` event can hold half a
 * command, or several commands at once (pipelining). The parser keeps unconsumed bytes between
 * calls to `feed()` and only returns values that are complete.
 */
export class RespParser {
  private buffer: Buffer = EMPTY;

  /** @param inline accept plain-text inline commands; the AOF turns this off, as it holds none. */
  constructor(private readonly inline = true) {}

  /** Appends a chunk and returns every value that is now complete, in order. */
  feed(chunk: Buffer): RespValue[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    const values: RespValue[] = [];
    let offset = 0;
    while (offset < this.buffer.length) {
      if (!this.inline && this.buffer[offset] !== 0x2a) {
        throw new RespProtocolError("expected '*'");
      }
      const parsed = parseValue(this.buffer, offset);
      if (parsed === undefined) break; // incomplete frame: wait for more data
      values.push(parsed.value);
      offset = parsed.next;
    }

    // Keep only the unconsumed tail for the next call.
    this.buffer = offset >= this.buffer.length ? EMPTY : this.buffer.subarray(offset);
    return values;
  }

  /** Number of bytes received but not yet parsed into a value. */
  get pending(): number {
    return this.buffer.length;
  }
}

function parseValue(buf: Buffer, offset: number, depth = 0): Parsed {
  switch (buf[offset]) {
    case 0x2b: // '+'
      return parseLine(buf, offset, (line) => ({ type: 'simple', value: line.toString() }));
    case 0x2d: // '-'
      return parseLine(buf, offset, (line) => ({ type: 'error', value: line.toString() }));
    case 0x3a: // ':'
      return parseLine(buf, offset, (line) => ({ type: 'integer', value: toInteger64(line) }));
    case 0x24: // '$'
      return parseBulk(buf, offset);
    case 0x2a: // '*'
      return parseArray(buf, offset, depth);
    default:
      return parseInline(buf, offset);
  }
}

/** Parses `<marker><text>\r\n`, handing the text (without marker and CRLF) to `make`. */
function parseLine(buf: Buffer, offset: number, make: (line: Buffer) => RespValue): Parsed {
  const end = findCRLF(buf, offset + 1);
  if (end === -1) return undefined;
  return { value: make(buf.subarray(offset + 1, end)), next: end + 2 };
}

/** `$<length>\r\n<bytes>\r\n`, or `$-1\r\n` for null. */
function parseBulk(buf: Buffer, offset: number): Parsed {
  const headerEnd = findCRLF(buf, offset + 1);
  if (headerEnd === -1) return undefined;

  const length = toInteger(buf.subarray(offset + 1, headerEnd));
  const start = headerEnd + 2;
  if (length === -1) return { value: { type: 'bulk', value: null }, next: start };
  if (length < 0 || length > MAX_BULK_LENGTH) {
    throw new RespProtocolError('invalid bulk length');
  }

  // The length prefix tells us exactly where the data ends, so "\r\n" inside it is fine.
  const end = start + length;
  if (buf.length < end + 2) return undefined;
  if (buf[end] !== CR || buf[end + 1] !== LF) {
    throw new RespProtocolError('expected CRLF after bulk string data');
  }
  // Copy, so a stored value does not keep the whole network chunk alive in memory.
  return { value: { type: 'bulk', value: Buffer.from(buf.subarray(start, end)) }, next: end + 2 };
}

/** `*<count>\r\n` followed by `count` values, or `*-1\r\n` for null. */
function parseArray(buf: Buffer, offset: number, depth: number): Parsed {
  if (depth >= MAX_DEPTH) throw new RespProtocolError('arrays nested too deeply');
  const headerEnd = findCRLF(buf, offset + 1);
  if (headerEnd === -1) return undefined;

  const count = toInteger(buf.subarray(offset + 1, headerEnd));
  let next = headerEnd + 2;
  if (count === -1) return { value: { type: 'array', value: null }, next };
  if (count < 0 || count > MAX_ARRAY_LENGTH) {
    throw new RespProtocolError('invalid multibulk length');
  }

  const items: RespValue[] = [];
  for (let i = 0; i < count; i++) {
    if (next >= buf.length) return undefined;
    const item = parseValue(buf, next, depth + 1);
    if (item === undefined) return undefined; // the whole array waits until every item arrived
    items.push(item.value);
    next = item.next;
  }
  return { value: { type: 'array', value: items }, next };
}

/** Inline command: `PING\r\n` or `ECHO hello\r\n`, split on spaces into an array of bulk strings. */
function parseInline(buf: Buffer, offset: number): Parsed {
  const end = buf.indexOf('\n', offset);
  if (end === -1) {
    if (buf.length - offset > MAX_INLINE_LENGTH) {
      throw new RespProtocolError('too big inline request');
    }
    return undefined;
  }
  const lineEnd = end > offset && buf[end - 1] === CR ? end - 1 : end;
  const words = buf
    .subarray(offset, lineEnd)
    .toString()
    .split(/[ \t]+/)
    .filter((word) => word.length > 0);
  const items: RespValue[] = words.map((word) => ({ type: 'bulk', value: Buffer.from(word) }));
  return { value: { type: 'array', value: items }, next: end + 1 };
}

/** Index of the "\r" in the next "\r\n" at or after `from`, or -1 if it has not arrived yet. */
function findCRLF(buf: Buffer, from: number): number {
  const index = buf.indexOf('\r\n', from);
  if (index === -1 && buf.length - from > MAX_INLINE_LENGTH) {
    throw new RespProtocolError('line too long');
  }
  return index;
}

function toInteger(bytes: Buffer): number {
  const text = bytes.toString();
  if (!/^-?\d+$/.test(text)) throw new RespProtocolError(`invalid integer '${text}'`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new RespProtocolError(`integer out of range '${text}'`);
  return value;
}

/** An integer reply is a signed 64-bit number: a bigint when it is too big for a JS number. */
function toInteger64(bytes: Buffer): number | bigint {
  const text = bytes.toString();
  if (!/^-?\d+$/.test(text)) throw new RespProtocolError(`invalid integer '${text}'`);
  const value = Number(text);
  if (Number.isSafeInteger(value)) return value;
  const big = BigInt(text);
  if (big < -(2n ** 63n) || big >= 2n ** 63n) {
    throw new RespProtocolError(`integer out of range '${text}'`);
  }
  return big;
}

// ---------------------------------------------------------------------------------------------
// Encoder
// ---------------------------------------------------------------------------------------------

/** Serialises a value into RESP bytes. */
export function encode(value: RespValue): Buffer {
  const parts: Buffer[] = [];
  write(value, parts);
  return parts.length === 1 ? (parts[0] as Buffer) : Buffer.concat(parts);
}

function write(value: RespValue, parts: Buffer[]): void {
  switch (value.type) {
    case 'simple':
      parts.push(Buffer.from(`+${singleLine(value.value)}\r\n`));
      return;
    case 'error':
      parts.push(Buffer.from(`-${singleLine(value.value)}\r\n`));
      return;
    case 'integer':
      parts.push(Buffer.from(`:${value.value}\r\n`));
      return;
    case 'bulk':
      if (value.value === null) {
        parts.push(Buffer.from('$-1\r\n'));
      } else {
        parts.push(Buffer.from(`$${value.value.length}\r\n`), value.value, CRLF_BYTES);
      }
      return;
    case 'array':
      if (value.value === null) {
        parts.push(Buffer.from('*-1\r\n'));
        return;
      }
      parts.push(Buffer.from(`*${value.value.length}\r\n`));
      for (const item of value.value) write(item, parts);
      return;
  }
}

const CRLF_BYTES = Buffer.from('\r\n');

/** Simple strings and errors cannot contain CR or LF, so replace them with spaces. */
function singleLine(text: string): string {
  return text.replace(/[\r\n]/g, ' ');
}

// ---------------------------------------------------------------------------------------------
// Constructors, so command handlers can write `simple('OK')` instead of object literals
// ---------------------------------------------------------------------------------------------

export const simple = (value: string): RespValue => ({ type: 'simple', value });
export const error = (value: string): RespValue => ({ type: 'error', value });
export const integer = (value: number | bigint): RespValue => ({ type: 'integer', value });
export const bulk = (value: Buffer | string | null): RespValue => ({
  type: 'bulk',
  value: typeof value === 'string' ? Buffer.from(value) : value,
});
export const array = (value: RespValue[] | null): RespValue => ({ type: 'array', value });

export const OK = simple('OK');
export const NULL_BULK = bulk(null);

/** A command must be an array of (non-null) bulk strings. Returns its argv, or null otherwise. */
export function toArgv(frame: RespValue): Buffer[] | null {
  if (frame.type !== 'array' || frame.value === null) return null;
  const argv: Buffer[] = [];
  for (const item of frame.value) {
    if (item.type !== 'bulk' || item.value === null) return null;
    argv.push(item.value);
  }
  return argv;
}
