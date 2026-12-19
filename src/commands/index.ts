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
  { name: 'set', arity: -3, handler: setCommand },
  {
    name: 'incr',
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
    arity: -2,
    handler: (argv, db) => integer(argv.slice(1).filter((k) => db.delete(key(k))).length),
  },
  {
    name: 'exists',
    arity: -2,
    // A key named twice counts twice, as in Redis.
    handler: (argv, db) => integer(argv.slice(1).filter((k) => db.has(key(k))).length),
  },

  // Lists -------------------------------------------------------------------------------------
  { name: 'lpush', arity: -3, handler: push(true) },
  { name: 'rpush', arity: -3, handler: push(false) },
  { name: 'lpop', arity: -2, handler: pop('lpop') },
  { name: 'rpop', arity: -2, handler: pop('rpop') },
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
      // Negative indexes count from the end; out-of-range indexes are clamped, as in Redis.
      const n = list.length;
      const from = Math.max(0, start < 0n ? Number(start) + n : Number(start));
      const to = stop < 0n ? Number(stop) + n : Number(stop);
      return array(to < 0 ? [] : list.slice(from, to + 1).map(bulk));
    },
  },

  // Hashes ------------------------------------------------------------------------------------
  {
    name: 'hset',
    arity: -4,
    handler: (argv, db) => {
      if (argv.length % 2 !== 0) return wrongArity('hset'); // field without a value
      const hash = lookupOrCreate<Hash>(db, key(argv[1]), Map);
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
    arity: -3,
    handler: (argv, db) => {
      const k = key(argv[1]);
      const hash = lookup<Hash>(db, k, Map);
      if (hash === undefined) return integer(0);
      const removed = argv.slice(2).filter((f) => hash.delete(key(f))).length;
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
    arity: -3,
    handler: (argv, db) => {
      const set = lookupOrCreate<StringSet>(db, key(argv[1]), Set);
      const before = set.size;
      for (const member of argv.slice(2)) set.add(key(member));
      return integer(set.size - before);
    },
  },
  {
    name: 'srem',
    arity: -3,
    handler: (argv, db) => {
      const k = key(argv[1]);
      const set = lookup<StringSet>(db, k, Set);
      if (set === undefined) return integer(0);
      const removed = argv.slice(2).filter((m) => set.delete(key(m))).length;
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
];

/** Command table, keyed by lower-case command name. */
export const commands = new Map<string, Command>(commandList.map((c) => [c.name, c]));

/**
 * Looks up the command named by argv[0], checks its arity and runs it.
 * Command names are case-insensitive: `ping`, `PING` and `PiNg` are the same command.
 */
export function dispatch(argv: Buffer[], db: Keyspace): RespValue {
  const nameBytes = argv[0];
  if (nameBytes === undefined) return error('ERR empty command');

  const name = nameBytes.toString();
  const command = commands.get(name.toLowerCase());
  if (command === undefined) return unknownCommand(name, argv);

  const { arity } = command;
  if ((arity > 0 && argv.length !== arity) || (arity < 0 && argv.length < -arity)) {
    return wrongArity(command.name);
  }
  try {
    return command.handler(argv, db);
  } catch (err) {
    if (err instanceof WrongTypeError) return WRONGTYPE;
    throw err;
  }
}

/*
 * Value types are told apart by their JavaScript class:
 *   string = Buffer, list = Buffer[], hash = Map<field, Buffer>, set = Set<member>.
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

/** LPUSH / RPUSH key element [element ...]: returns the new length. */
function push(atHead: boolean): CommandHandler {
  return (argv, db) => {
    const list = lookupOrCreate<List>(db, key(argv[1]), Array);
    const items = argv.slice(2);
    if (atHead) {
      // LPUSH a b c leaves c first. Rebuilt in place, since unshift(...items) overflows the stack
      // for a very long argv. shortcut: arrays make LPUSH/LPOP O(n); use a deque if it shows up.
      const old = list.splice(0);
      for (let i = items.length - 1; i >= 0; i--) list.push(items[i] as Buffer);
      for (const item of old) list.push(item);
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
    if (list.length === 0) db.delete(k); // Redis never keeps an empty list
    return count === undefined ? bulk(taken[0] as Buffer) : array(taken.map(bulk));
  };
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
