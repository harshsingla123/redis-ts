import { NULL_BULK, OK, bulk, error, integer, simple, type RespValue } from '../protocol/resp.js';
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
      const value = db.get(key(argv[1]));
      return value === undefined ? NULL_BULK : bulk(value as Buffer);
    },
  },
  { name: 'set', arity: -3, handler: setCommand },
  {
    name: 'incr',
    arity: 2,
    handler: (argv, db) => {
      const k = key(argv[1]);
      const current = db.get(k);
      const n = current === undefined ? 0n : parseInt64(current as Buffer);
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
  return command.handler(argv, db);
}

const NOT_AN_INTEGER = error('ERR value is not an integer or out of range');
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** Key bytes as a Map key. latin1 maps each byte to one character, so binary keys survive. */
function key(bytes: Buffer | undefined): string {
  return (bytes as Buffer).toString('latin1');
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
