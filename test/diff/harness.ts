import { once } from 'node:events';
import net from 'node:net';
import { RespParser, array, bulk, encode, type RespValue } from '../../src/protocol/resp.js';
import { startServer } from '../../src/server.js';

/*
 * Differential testing: the same commands go to a real Redis and to redis-ts, and every reply must
 * match. Real Redis is the specification, so no expected values are written by hand.
 */

export type Arg = string | Buffer;

/** A minimal client: one connection, replies matched to commands in order. */
export class Client {
  private readonly parser = new RespParser();
  private readonly waiting: ((reply: RespValue) => void)[] = [];
  /** Replies no command was waiting for: pub/sub messages, or a command's second reply. */
  private readonly unclaimed: RespValue[] = [];

  private constructor(private readonly socket: net.Socket) {
    socket.on('data', (chunk) => {
      for (const reply of this.parser.feed(chunk)) {
        const waiter = this.waiting.shift();
        if (waiter) waiter(reply);
        else this.unclaimed.push(reply);
      }
    });
  }

  /** The unclaimed replies so far, after giving any in flight a moment to arrive. */
  async pushed(): Promise<RespValue[]> {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return this.unclaimed.splice(0);
  }

  static async connect(port: number, host = '127.0.0.1'): Promise<Client> {
    const socket = net.connect(port, host);
    await once(socket, 'connect');
    return new Client(socket);
  }

  send(args: Arg[]): Promise<RespValue> {
    return new Promise((resolve) => {
      this.waiting.push(resolve);
      this.socket.write(encode(array(args.map((a) => bulk(a)))));
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

/**
 * Where the reference Redis is. With REDIS_URL set (as in CI), it must be reachable and the tests
 * fail otherwise; without it, 127.0.0.1:6379 is tried and the tests are skipped if nothing answers.
 */
export async function findReference(): Promise<{ host: string; port: number } | null> {
  const url = new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  const target = { host: url.hostname, port: Number(url.port || 6379) };
  try {
    const client = await Client.connect(target.port, target.host);
    client.close();
    return target;
  } catch (err) {
    if (process.env.REDIS_URL !== undefined) throw err;
    return null;
  }
}

/**
 * The reference connection works in database 15, which must be empty when the run starts, so
 * flushing it between scenarios can only ever delete keys these tests wrote.
 */
export async function connectReference(target: { host: string; port: number }): Promise<Client> {
  const client = await Client.connect(target.port, target.host);
  const selected = await client.send(['SELECT', '15']);
  const size = await client.send(['DBSIZE']);
  if (show(selected) !== '+OK' || show(size) !== ':0') {
    client.close();
    throw new Error(
      `database 15 at ${target.host}:${target.port} is not empty; the differential tests flush ` +
        'it between scenarios, so they will not run against it',
    );
  }
  return client;
}

/** A fresh redis-ts on a free port, with an empty keyspace. */
export async function startOurs(): Promise<{
  client: Client;
  port: number;
  stop: () => Promise<void>;
}> {
  const server = startServer({ port: 0, host: '127.0.0.1', log: false });
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  const client = await Client.connect(port);
  return {
    client,
    port,
    stop: async () => {
      client.close();
      server.close();
      await once(server, 'close');
    },
  };
}

/** A shown reply: +simple, -error, :integer, $bulk, $nil, *nil, or an array of those. */
export type Shown = string | Shown[];

/** Turns a reply into something short and readable for test failure messages. */
export function show(reply: RespValue): Shown {
  switch (reply.type) {
    case 'simple':
      return `+${reply.value}`;
    case 'error':
      return `-${reply.value}`;
    case 'integer':
      return `:${reply.value}`;
    case 'bulk':
      return reply.value === null ? '$nil' : `$${reply.value.toString('latin1')}`;
    case 'array':
      return reply.value === null ? '*nil' : reply.value.map(show);
  }
}

/**
 * Replies that are allowed to differ, normalized so they compare equal:
 * - SMEMBERS and HGETALL order depends on Redis' internal encoding, so they are sorted.
 * - TTL and PTTL depend on the moment each server ran the command, so they may be off by a bit.
 */
export function sameReply(command: string, ours: Shown, theirs: Shown): boolean {
  const name = command.toLowerCase();
  if (Array.isArray(ours) && Array.isArray(theirs)) {
    if (name === 'smembers') return same([...ours].sort(), [...theirs].sort());
    if (name === 'hgetall') return same(pairs(ours), pairs(theirs));
  }
  if (
    (name === 'ttl' || name === 'pttl') &&
    typeof ours === 'string' &&
    typeof theirs === 'string'
  ) {
    const a = Number(ours.slice(1));
    const b = Number(theirs.slice(1));
    const slack = name === 'ttl' ? 1 : 100;
    if (ours[0] === ':' && theirs[0] === ':' && a > 0 && b > 0) return Math.abs(a - b) <= slack;
  }
  return same(ours, theirs);
}

const same = (a: Shown, b: Shown) => JSON.stringify(a) === JSON.stringify(b);

function pairs(flat: Shown[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < flat.length; i += 2) out.push(JSON.stringify([flat[i], flat[i + 1]]));
  return out.sort();
}

/** Writes a command the way redis-cli would show it, quoting arguments that need it. */
export function describe(args: Arg[]): string {
  return args
    .map((a) => {
      const text = a.toString('latin1');
      return /^[\x21-\x7e]+$/.test(text) && !text.includes('"') ? text : JSON.stringify(text);
    })
    .join(' ');
}
