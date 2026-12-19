import {
  NULL_BULK,
  OK,
  array,
  bulk,
  error,
  integer,
  simple,
  type RespValue,
} from '../protocol/resp.js';
import { SortedSet } from '../datatypes/skiplist.js';
import type { Keyspace } from '../store/keyspace.js';

/**
 * A command handler receives the full argv (argv[0] is the command name) and the keyspace to work
 * on, and returns a reply.
 */
export type CommandHandler = (argv: Buffer[], db: Keyspace) => RespValue;

export interface Command {
  /** Lower-case name, as Redis reports it in error messages. */
  name: string;
  /**
   * Redis' arity convention, counting the command name itself:
   * a positive number means exactly that many arguments, a negative number means at least -n.
   * PING is -1 (PING, PING msg), ECHO is 2 (ECHO msg).
   */
  arity: number;
  /** Changes data, so it is logged to the append-only file. */
  write?: boolean;
  /** Can add data, so it is refused when eviction cannot get under maxmemory (Redis' denyoom). */
  denyoom?: boolean;
  handler: CommandHandler;
}

const PONG = simple('PONG');

const commandList: Command[] = [
  {
    name: 'ping',
    arity: -1,
    handler: (argv) => {
      if (argv.length > 2) return wrongArity('ping');
      return argv.length === 2 ? bulk(argv[1] as Buffer) : PONG;
    },
  },
  {
    name: 'echo',
    arity: 2,
    handler: (argv) => bulk(argv[1] as Buffer),
  },
  {
    name: 'get',
    arity: 2,
    handler: (argv, db) => {
      const value = lookup<Buffer>(db, key(argv[1]), Buffer);
      return value === undefined ? NULL_BULK : bulk(value);
    },
  },
  { name: 'set', arity: -3, write: true, denyoom: true, handler: setCommand },
  {
    name: 'incr',
    write: true,
    denyoom: true,
    arity: 2,
    handler: (argv, db) => {
      const k = key(argv[1]);
      const current = lookup<Buffer>(db, k, Buffer);
      const n = current === undefined ? 0n : parseInt64(current);
      if (n === null) return NOT_AN_INTEGER;
      if (n === INT64_MAX) return error('ERR increment or decrement would overflow');
      db.set(k, Buffer.from(String(n + 1n)), true); // INCR keeps the key's TTL
      return integer(n + 1n);
    },
  },
  {
    name: 'del',
    write: true,
    arity: -2,
    handler: (argv, db) => integer(argv.slice(1).filter((k) => db.delete(key(k))).length),
  },
  {
    name: 'exists',
    arity: -2,
    // A key named twice counts twice, as in Redis.
    handler: (argv, db) => integer(argv.slice(1).filter((k) => db.has(key(k))).length),
  },

  { name: 'dbsize', arity: 1, handler: (_argv, db) => integer(db.size) },

  // Expiry ------------------------------------------------------------------------------------
  { name: 'expire', arity: 3, write: true, handler: expire('expire', 1000n, false) },
  { name: 'pexpire', arity: 3, write: true, handler: expire('pexpire', 1n, false) },
  { name: 'expireat', arity: 3, write: true, handler: expire('expireat', 1000n, true) },
  { name: 'pexpireat', arity: 3, write: true, handler: expire('pexpireat', 1n, true) },
  { name: 'ttl', arity: 2, handler: ttl(1000) },
  { name: 'pttl', arity: 2, handler: ttl(1) },
  {
    name: 'persist',
    write: true,
    arity: 2,
    handler: (argv, db) => integer(db.persist(key(argv[1])) ? 1 : 0),
  },

  // Lists -------------------------------------------------------------------------------------
  { name: 'lpush', arity: -3, write: true, denyoom: true, handler: push(true) },
  { name: 'rpush', arity: -3, write: true, denyoom: true, handler: push(false) },
  { name: 'lpop', arity: -2, write: true, handler: pop('lpop') },
  { name: 'rpop', arity: -2, write: true, handler: pop('rpop') },
  {
    name: 'llen',
    arity: 2,
    handler: (argv, db) => integer(lookup<List>(db, key(argv[1]), Array)?.length ?? 0),
  },
  {
    name: 'lrange',
    arity: 4,
    handler: (argv, db) => {
      const start = parseInt64(argv[2] as Buffer);
      const stop = parseInt64(argv[3] as Buffer);
      if (start === null || stop === null) return NOT_AN_INTEGER;
      const list = lookup<List>(db, key(argv[1]), Array) ?? [];
      const range = indexRange(start, stop, list.length);
      return array(range ? list.slice(range[0], range[1] + 1).map(bulk) : []);
    },
  },

  // Hashes ------------------------------------------------------------------------------------
  {
    name: 'hset',
    write: true,
    denyoom: true,
    arity: -4,
    handler: (argv, db) => {
      if (argv.length % 2 !== 0) return wrongArity('hset'); // field without a value
      const hash = lookupOrCreate<Hash>(db, key(argv[1]), Map);
      db.touch(key(argv[1])); // even when the values are the same, as in Redis
      let added = 0;
      for (let i = 2; i < argv.length; i += 2) {
        const field = key(argv[i]);
        if (!hash.has(field)) added++;
        hash.set(field, argv[i + 1] as Buffer);
      }
      return integer(added);
    },
  },
  {
    name: 'hget',
    arity: 3,
    handler: (argv, db) => {
      const value = lookup<Hash>(db, key(argv[1]), Map)?.get(key(argv[2]));
      return value === undefined ? NULL_BULK : bulk(value);
    },
  },
  {
    name: 'hdel',
    write: true,
    arity: -3,
    handler: (argv, db) => {
      const k = key(argv[1]);
      const hash = lookup<Hash>(db, k, Map);
      if (hash === undefined) return integer(0);
      const removed = argv.slice(2).filter((f) => hash.delete(key(f))).length;
      if (removed > 0) db.touch(k);
      if (hash.size === 0) db.delete(k);
      return integer(removed);
    },
  },
  {
    name: 'hgetall',
    arity: 2,
    handler: (argv, db) => {
      const hash = lookup<Hash>(db, key(argv[1]), Map) ?? new Map<string, Buffer>();
      return array([...hash].flatMap(([field, value]) => [bulk(fromKey(field)), bulk(value)]));
    },
  },
  {
    name: 'hlen',
    arity: 2,
    handler: (argv, db) => integer(lookup<Hash>(db, key(argv[1]), Map)?.size ?? 0),
  },
  {
    name: 'hexists',
    arity: 3,
    handler: (argv, db) => integer(lookup<Hash>(db, key(argv[1]), Map)?.has(key(argv[2])) ? 1 : 0),
  },

  // Sets --------------------------------------------------------------------------------------
  {
    name: 'sadd',
    write: true,
    denyoom: true,
    arity: -3,
    handler: (argv, db) => {
      const set = lookupOrCreate<StringSet>(db, key(argv[1]), Set);
      const before = set.size;
      for (const member of argv.slice(2)) set.add(key(member));
      if (set.size > before) db.touch(key(argv[1]));
      return integer(set.size - before);
    },
  },
  {
    name: 'srem',
    write: true,
    arity: -3,
    handler: (argv, db) => {
      const k = key(argv[1]);
      const set = lookup<StringSet>(db, k, Set);
      if (set === undefined) return integer(0);
      const removed = argv.slice(2).filter((m) => set.delete(key(m))).length;
      if (removed > 0) db.touch(k);
      if (set.size === 0) db.delete(k);
      return integer(removed);
    },
  },
  {
    name: 'smembers',
    arity: 2,
    handler: (argv, db) =>
      array([...(lookup<StringSet>(db, key(argv[1]), Set) ?? [])].map((m) => bulk(fromKey(m)))),
  },
  {
    name: 'sismember',
    arity: 3,
    handler: (argv, db) =>
      integer(lookup<StringSet>(db, key(argv[1]), Set)?.has(key(argv[2])) ? 1 : 0),
  },
  {
    name: 'scard',
    arity: 2,
    handler: (argv, db) => integer(lookup<StringSet>(db, key(argv[1]), Set)?.size ?? 0),
  },

  // Sorted sets -------------------------------------------------------------------------------
  {
    name: 'zadd',
    write: true,
    denyoom: true,
    arity: -4,
    handler: (argv, db) => {
      if (argv.length % 2 !== 0) return error('ERR syntax error'); // score without a member
      // Every score is checked before anything is added, so a bad one changes nothing.
      const pairs: Array<[score: number, member: string]> = [];
      for (let i = 2; i < argv.length; i += 2) {
        const score = parseScore(argv[i] as Buffer);
        if (score === null) return NOT_A_FLOAT;
        pairs.push([score, key(argv[i + 1])]);
      }
      const zset = lookupOrCreate<SortedSet>(db, key(argv[1]), SortedSet);
      let added = 0;
      let changed = false;
      for (const [score, member] of pairs) {
        const old = zset.score(member);
        if (zset.add(member, score)) added++;
        if (old !== score) changed = true; // new, or moved: the same score is no change
      }
      if (changed) db.touch(key(argv[1]));
      return integer(added);
    },
  },
  {
    name: 'zincrby',
    write: true,
    denyoom: true,
    arity: 4,
    handler: (argv, db) => {
      const increment = parseScore(argv[2] as Buffer);
      if (increment === null) return NOT_A_FLOAT;
      const zset = lookupOrCreate<SortedSet>(db, key(argv[1]), SortedSet);
      const member = key(argv[3]);
      const score = (zset.score(member) ?? 0) + increment;
      // Only inf + -inf gets here, so the set already exists and is left unchanged.
      if (Number.isNaN(score)) return error('ERR resulting score is not a number (NaN)');
      if (zset.score(member) !== score) db.touch(key(argv[1])); // ZINCRBY by 0 changes nothing
      zset.add(member, score);
      return bulk(formatScore(score));
    },
  },
  {
    name: 'zrem',
    write: true,
    arity: -3,
    handler: (argv, db) => {
      const k = key(argv[1]);
      const zset = lookup<SortedSet>(db, k, SortedSet);
      if (zset === undefined) return integer(0);
      const removed = argv.slice(2).filter((m) => zset.remove(key(m))).length;
      if (removed > 0) db.touch(k);
      if (zset.size === 0) db.delete(k);
      return integer(removed);
    },
  },
  {
    name: 'zscore',
    arity: 3,
    handler: (argv, db) => {
      const score = lookup<SortedSet>(db, key(argv[1]), SortedSet)?.score(key(argv[2]));
      return score === undefined ? NULL_BULK : bulk(formatScore(score));
    },
  },
  {
    name: 'zcard',
    arity: 2,
    handler: (argv, db) => integer(lookup<SortedSet>(db, key(argv[1]), SortedSet)?.size ?? 0),
  },
  {
    name: 'zrank',
    arity: 3,
    handler: (argv, db) => {
      const rank = lookup<SortedSet>(db, key(argv[1]), SortedSet)?.rank(key(argv[2]));
      return rank === undefined ? NULL_BULK : integer(rank);
    },
  },
  {
    name: 'zrange',
    arity: -4,
    handler: (argv, db) => {
      const withScores = withScoresOption(argv);
      if (withScores === null) return error('ERR syntax error');
      const start = parseInt64(argv[2] as Buffer);
      const stop = parseInt64(argv[3] as Buffer);
      if (start === null || stop === null) return NOT_AN_INTEGER;
      const zset = lookup<SortedSet>(db, key(argv[1]), SortedSet);
      const range = zset && indexRange(start, stop, zset.size);
      return entries(range ? zset.rangeByRank(range[0], range[1]) : [], withScores);
    },
  },
  {
    name: 'zrangebyscore',
    arity: -4,
    handler: (argv, db) => {
      const withScores = withScoresOption(argv);
      if (withScores === null) return error('ERR syntax error');
      const min = parseBound(argv[2] as Buffer);
      const max = parseBound(argv[3] as Buffer);
      if (min === null || max === null) return error('ERR min or max is not a float');
      const zset = lookup<SortedSet>(db, key(argv[1]), SortedSet);
      const found = zset?.rangeByScore(min.value, max.value, min.exclusive, max.exclusive);
      return entries(found ?? [], withScores);
    },
  },
];

/** Command table, keyed by lower-case command name. */
export const commands = new Map<string, Command>(commandList.map((c) => [c.name, c]));

/**
 * The unknown-command or wrong-arity error for argv, or null if it may run. `arity` is given for
 * the commands the server handles itself (MULTI, ROLE, ...); others come from the command table.
 */
export function checkCommand(argv: Buffer[], arity?: number): RespValue | null {
  const name = (argv[0] as Buffer).toString();
  const expected = arity ?? commands.get(name.toLowerCase())?.arity;
  if (expected === undefined) return unknownCommand(name, argv);
  if ((expected > 0 && argv.length !== expected) || (expected < 0 && argv.length < -expected)) {
    return wrongArity(name.toLowerCase());
  }
  return null;
}

/**
 * Looks up the command named by argv[0], checks its arity and runs it.
 * Command names are case-insensitive: `ping`, `PING` and `PiNg` are the same command.
 */
export function dispatch(argv: Buffer[], db: Keyspace): RespValue {
  if (argv[0] === undefined) return error('ERR empty command');
  const invalid = checkCommand(argv);
  if (invalid) return invalid;
  const command = commands.get(argv[0].toString().toLowerCase()) as Command;
  try {
    return command.handler(argv, db);
  } catch (err) {
    if (err instanceof WrongTypeError) return WRONGTYPE;
    throw err;
  }
}

/**
 * What to append to the AOF for a command that just ran: a list of argvs, often empty.
 *
 * Only write commands that changed something are logged. An error, or a null reply (SET NX that
 * did not set, LPOP on a missing key), means nothing changed. Relative times are turned into an
 * absolute PEXPIREAT, read back from the keyspace, so a TTL does not restart when the file is
 * replayed later; an EXPIRE that deleted the key becomes DEL.
 */
export function aofEntries(argv: Buffer[], reply: RespValue, db: Keyspace): Buffer[][] {
  const command = commands.get((argv[0] as Buffer).toString().toLowerCase());
  if (!command?.write || reply.type === 'error' || reply.value === null) return [];

  const k = argv[1] as Buffer;
  const expiresAt = db.getExpiry(key(k));
  const pexpireat = () => [Buffer.from('PEXPIREAT'), k, Buffer.from(String(expiresAt))];
  switch (command.name) {
    case 'set': {
      // It succeeded, so a plain SET gives the same result; any EX / PX becomes PEXPIREAT.
      const plain = argv.slice(0, 3);
      return expiresAt === undefined ? [plain] : [plain, pexpireat()];
    }
    case 'expire':
    case 'pexpire':
    case 'expireat':
    case 'pexpireat':
      if (reply.value === 0) return []; // no such key
      return [expiresAt === undefined ? [Buffer.from('DEL'), k] : pexpireat()];
    default:
      return [argv];
  }
}

/*
 * Value types are told apart by their JavaScript class:
 *   string = Buffer, list = Buffer[], hash = Map<field, Buffer>, set = Set<member>,
 *   sorted set = SortedSet.
 * Hash fields and set members are binary-safe latin1 strings, like keys (see `key`).
 */
type List = Buffer[];
type Hash = Map<string, Buffer>;
type StringSet = Set<string>;

const WRONGTYPE = error('WRONGTYPE Operation against a key holding the wrong kind of value');

/** Thrown when a key holds another type than the command works on; dispatch replies WRONGTYPE. */
class WrongTypeError extends Error {}

/** Returns the key's value, or undefined if it is missing. Throws WrongTypeError for another type. */
function lookup<T>(
  db: Keyspace,
  k: string,
  type: abstract new (...args: never[]) => unknown,
): T | undefined {
  const value = db.get(k);
  if (value !== undefined && !(value instanceof type)) throw new WrongTypeError();
  return value as T | undefined;
}

/** Like `lookup`, but stores a new empty value if the key is missing. */
function lookupOrCreate<T>(db: Keyspace, k: string, type: new () => unknown): T {
  let value = lookup<T>(db, k, type);
  if (value === undefined) db.set(k, (value = new type() as T));
  return value;
}

/**
 * EXPIRE / PEXPIRE key seconds|ms, and EXPIREAT / PEXPIREAT key unix-time: 1 if the TTL was set,
 * 0 if the key does not exist. A time already in the past deletes the key at once, as in Redis.
 */
function expire(name: string, msPerUnit: bigint, absolute: boolean): CommandHandler {
  return (argv, db) => {
    const n = parseInt64(argv[2] as Buffer);
    if (n === null) return NOT_AN_INTEGER;
    const now = BigInt(Date.now());
    const ms = n * msPerUnit;
    const at = absolute ? ms : now + ms;
    if (ms < INT64_MIN || ms > INT64_MAX || at < INT64_MIN || at > INT64_MAX) {
      return error(`ERR invalid expire time in '${name}' command`);
    }
    const k = key(argv[1]);
    if (!db.has(k)) return integer(0);
    if (at <= now && !db.loading)
      db.delete(k); // while loading the AOF, expiry waits
    else db.setExpiry(k, Number(at));
    return integer(1);
  };
}

/** TTL / PTTL key: time left, -1 if the key has no TTL, -2 if it does not exist. */
function ttl(msPerUnit: number): CommandHandler {
  return (argv, db) => {
    const k = key(argv[1]);
    if (!db.has(k)) return integer(-2);
    const expiresAt = db.getExpiry(k);
    if (expiresAt === undefined) return integer(-1);
    const left = Math.max(0, expiresAt - Date.now());
    // Redis rounds TTL to the nearest second.
    return integer(Math.floor((left + msPerUnit / 2) / msPerUnit));
  };
}

/** LPUSH / RPUSH key element [element ...]: returns the new length. */
function push(atHead: boolean): CommandHandler {
  return (argv, db) => {
    const list = lookupOrCreate<List>(db, key(argv[1]), Array);
    db.touch(key(argv[1]));
    const items = argv.slice(2);
    if (atHead) {
      // LPUSH a b c leaves c first. unshift is one native memory move (a rebuild in JS was 50x
      // slower under load); chunked, because unshift(...items) overflows the stack for a huge argv.
      // shortcut: still O(n) per LPUSH/LPOP on long lists; use a deque if benchmarks demand it.
      for (let i = 0; i < items.length; i += 10_000) {
        list.unshift(...items.slice(i, i + 10_000).reverse());
      }
    } else {
      for (const item of items) list.push(item);
    }
    return integer(list.length);
  };
}

/** LPOP / RPOP key [count]: one element, or an array of up to count elements. */
function pop(name: 'lpop' | 'rpop'): CommandHandler {
  return (argv, db) => {
    if (argv.length > 3) return wrongArity(name);
    let count: number | undefined;
    if (argv.length === 3) {
      const n = parseInt64(argv[2] as Buffer);
      if (n === null || n < 0n) return error('ERR value is out of range, must be positive');
      count = Number(n);
    }
    const k = key(argv[1]);
    const list = lookup<List>(db, k, Array);
    if (list === undefined) return count === undefined ? NULL_BULK : array(null);

    const taken =
      name === 'lpop'
        ? list.splice(0, count ?? 1)
        : list.splice(Math.max(0, list.length - (count ?? 1))).reverse();
    if (taken.length > 0) db.touch(k);
    if (list.length === 0) db.delete(k); // Redis never keeps an empty list
    return count === undefined ? bulk(taken[0] as Buffer) : array(taken.map(bulk));
  };
}

/**
 * Redis' index rules for LRANGE and ZRANGE: negative indexes count from the end, then both ends are
 * clamped to the collection. Returns null when the range is empty.
 */
function indexRange(start: bigint, stop: bigint, length: number): [number, number] | null {
  const from = Math.max(0, start < 0n ? Number(start) + length : Number(start));
  const to = Math.min(length - 1, stop < 0n ? Number(stop) + length : Number(stop));
  return from > to ? null : [from, to];
}

const NOT_A_FLOAT = error('ERR value is not a valid float');

/**
 * C's strtod, which Redis uses to read scores, applied to a whole string: leading whitespace,
 * decimal or hex (0x1p4) notation, inf / infinity. Null if not all of it is a number, or if it is
 * NaN. `outOfRange` is strtod's ERANGE: too big (became infinity) or too small (became 0).
 */
function strtod(text: string): { value: number; outOfRange: boolean } | null {
  const s = text.replace(/^[ \t\n\v\f\r]+/, '');
  if (/^[+-]?inf(inity)?$/i.test(s))
    return { value: s[0] === '-' ? -Infinity : Infinity, outOfRange: false };
  let value: number;
  let digits: string; // the mantissa's digits, to tell a real 0 from an underflow
  const hex = /^([+-]?)0x([0-9a-f]*)\.?([0-9a-f]*)(?:p([+-]?[0-9]+))?$/i.exec(s);
  if (hex) {
    const [, sign, whole = '', fraction = '', exponent = '0'] = hex;
    digits = whole + fraction;
    if (digits === '') return null;
    let e = Number(exponent) - 4 * fraction.length;
    value = Number(BigInt(`0x${digits}`));
    // Scale in steps, so a large mantissa with a large negative exponent does not become 0 early.
    for (; e > 1000; e -= 1000) value *= 2 ** 1000;
    for (; e < -1000; e += 1000) value *= 2 ** -1000;
    value = (sign === '-' ? -value : value) * 2 ** e;
  } else if (/^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$/.test(s)) {
    digits = s.split(/[eE]/)[0] as string;
    value = Number(s);
  } else {
    return null;
  }
  const outOfRange = !Number.isFinite(value) || (value === 0 && /[1-9a-f]/i.test(digits));
  return { value, outOfRange };
}

/** A score for ZADD / ZINCRBY. Like Redis' string2d: no spaces around it, no NaN, no overflow. */
function parseScore(bytes: Buffer): number | null {
  const text = bytes.toString('latin1');
  if (text === '' || /^[ \t\n\v\f\r]|[ \t\n\v\f\r]$/.test(text)) return null;
  const n = strtod(text);
  return n === null || n.outOfRange ? null : n.value;
}

/**
 * A ZRANGEBYSCORE bound, with a `(` in front to leave that score out. Redis calls strtod here
 * directly, which is looser than for scores: an empty bound is 0, leading spaces are fine, and
 * 1e400 is infinity.
 */
function parseBound(bytes: Buffer): { value: number; exclusive: boolean } | null {
  const exclusive = bytes[0] === 0x28; // '('
  const text = bytes.toString('latin1', exclusive ? 1 : 0);
  if (text === '') return { value: 0, exclusive };
  const n = strtod(text);
  return n === null ? null : { value: n.value, exclusive };
}

/** Scores are sent as bulk strings; Redis spells infinity `inf`. */
export function formatScore(score: number): string {
  if (score === Infinity) return 'inf';
  if (score === -Infinity) return '-inf';
  return String(score);
}

/** ZRANGE and ZRANGEBYSCORE accept only WITHSCORES after their 3 arguments. Null = syntax error. */
function withScoresOption(argv: Buffer[]): boolean | null {
  if (argv.length === 4) return false;
  return argv.length === 5 && (argv[4] as Buffer).toString().toLowerCase() === 'withscores'
    ? true
    : null;
}

/** Members, or member, score, member, score... with WITHSCORES. */
function entries(found: Array<[member: string, score: number]>, withScores: boolean): RespValue {
  return array(
    found.flatMap(([member, score]) =>
      withScores ? [bulk(fromKey(member)), bulk(formatScore(score))] : [bulk(fromKey(member))],
    ),
  );
}

const NOT_AN_INTEGER = error('ERR value is not an integer or out of range');
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** Key bytes as a Map key. latin1 maps each byte to one character, so binary keys survive. */
function key(bytes: Buffer | undefined): string {
  return (bytes as Buffer).toString('latin1');
}

/** The reverse of `key`: the original bytes of a stored field or member. */
function fromKey(text: string): Buffer {
  return Buffer.from(text, 'latin1');
}

/**
 * Parses a signed 64-bit integer as strictly as Redis does: no `+`, no spaces, no leading zeros,
 * no `-0`. Returns null if the bytes are not such an integer.
 */
export function parseInt64(bytes: Buffer): bigint | null {
  const text = bytes.toString('latin1');
  if (!/^(0|-?[1-9][0-9]*)$/.test(text)) return null;
  const n = BigInt(text);
  return n < INT64_MIN || n > INT64_MAX ? null : n;
}

/** SET key value [NX | XX] [EX seconds | PX milliseconds] */
function setCommand(argv: Buffer[], db: Keyspace): RespValue {
  let condition: 'nx' | 'xx' | undefined;
  let unit: 'ex' | 'px' | undefined;
  let ttlArg: Buffer | undefined;

  // Same rules as Redis: NX and XX exclude each other, as do EX and PX; repeating one is allowed.
  for (let i = 3; i < argv.length; i++) {
    const opt = (argv[i] as Buffer).toString().toLowerCase();
    const next = argv[i + 1];
    if ((opt === 'nx' && condition !== 'xx') || (opt === 'xx' && condition !== 'nx')) {
      condition = opt;
    } else if (
      ((opt === 'ex' && unit !== 'px') || (opt === 'px' && unit !== 'ex')) &&
      next !== undefined
    ) {
      unit = opt;
      ttlArg = next;
      i++;
    } else {
      return error('ERR syntax error');
    }
  }

  let expiresAt: number | undefined;
  if (ttlArg !== undefined) {
    const ttl = parseInt64(ttlArg);
    if (ttl === null) return NOT_AN_INTEGER;
    const at = BigInt(Date.now()) + (unit === 'ex' ? ttl * 1000n : ttl);
    if (ttl <= 0n || at > INT64_MAX) return error("ERR invalid expire time in 'set' command");
    expiresAt = Number(at);
  }

  const k = key(argv[1]);
  if (condition !== undefined && db.has(k) !== (condition === 'xx')) return NULL_BULK;
  db.set(k, argv[2]);
  if (expiresAt !== undefined) db.setExpiry(k, expiresAt);
  return OK;
}

function wrongArity(name: string): RespValue {
  return error(`ERR wrong number of arguments for '${name}' command`);
}

/** Same text as Redis 7: the name as typed, then up to ~128 characters of arguments. */
function unknownCommand(name: string, argv: Buffer[]): RespValue {
  let args = '';
  for (let i = 1; i < argv.length && args.length < 128; i++) {
    args += `'${(argv[i] as Buffer).toString().slice(0, 128 - args.length)}' `;
  }
  return error(`ERR unknown command '${name.slice(0, 128)}', with args beginning with: ${args}`);
}
