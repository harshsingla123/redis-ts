import { createHash, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { aofEntries, checkCommand, commands, dispatch } from './commands/index.js';
import { AppendOnlyFile, FSYNC_POLICIES, replayAof, type FsyncPolicy } from './persistence/aof.js';
import { Replication, type Connection } from './replication/replication.js';
import { snapshot } from './replication/snapshot.js';
import { PubSub, type Kind, type Subscriber } from './pubsub/pubsub.js';
import { info } from './info.js';
import { Keyspace, Watch } from './store/keyspace.js';
import { EVICTION_POLICIES, parseBytes, type EvictionPolicy } from './store/memory.js';
import {
  RespParser,
  RespProtocolError,
  NULL_BULK,
  OK,
  array,
  bulk,
  encode,
  error,
  integer,
  simple,
  toArgv,
  type RespValue,
} from './protocol/resp.js';

/** Port 6380, so a real Redis on 6379 can run next to this server for comparison tests. */
export const DEFAULT_PORT = 6380;

export interface ServerOptions {
  port?: number;
  host?: string;
  /** Log connections and errors to the console (default true). Tests turn this off. */
  log?: boolean;
  /** Persist writes to an append-only file, replayed at startup. Off by default, as in Redis. */
  aof?: { path: string; fsync?: FsyncPolicy };
  /** Start as a replica of this primary, like Redis' `replicaof` setting. */
  replicaOf?: { host: string; port: number };
  /** Bytes of recent writes kept for replicas that reconnect (default 1 MB, as in Redis). */
  replBacklogSize?: number;
  /** Most bytes the data may use (an estimate, see store/memory.ts); 0, the default, is no limit. */
  maxmemory?: number;
  /** What to delete when over maxmemory (default noeviction: refuse writes that add data). */
  maxmemoryPolicy?: EvictionPolicy;
  /** Clients must send this with AUTH before anything else, like Redis' `requirepass`. */
  password?: string;
}

const READONLY = error("READONLY You can't write against a read only replica.");
const QUEUED = simple('QUEUED');
const EXECABORT = error('EXECABORT Transaction discarded because of previous errors.');
const NOT_IN_MULTI = error('ERR Command not allowed inside a transaction');
const NOAUTH = error('NOAUTH Authentication required.');
/** A client that has not sent the password can't make the server buffer more than this. */
const MAX_BYTES_BEFORE_AUTH = 64 * 1024;
const OOM_MESSAGE = "OOM command not allowed when used memory > 'maxmemory'.";
const OOM = error(OOM_MESSAGE);
/** Arity of the commands the server handles itself, outside the command table. */
const SERVER_ARITY: Record<string, number> = {
  auth: -2,
  multi: 1,
  exec: 1,
  discard: 1,
  watch: -2,
  unwatch: 1,
  replicaof: 3,
  slaveof: 3,
  role: 1,
  replconf: -1,
  psync: -3,
  subscribe: -2,
  unsubscribe: -1,
  psubscribe: -2,
  punsubscribe: -1,
  publish: 3,
  pubsub: -2,
  info: -1,
};
/** All a subscribed client may run, as in Redis with RESP2. */
const SUBSCRIBED_OK = new Set(['subscribe', 'unsubscribe', 'psubscribe', 'punsubscribe', 'ping']);

/**
 * Starts the TCP server. Each connection gets its own RESP parser, because a command can be split
 * across several `data` events and each client's partial bytes must be kept apart.
 */
export function startServer(options: ServerOptions = {}): net.Server {
  const { port = DEFAULT_PORT, host, log = true } = options;
  const say = log ? console.log : () => {};
  const db = new Keyspace(); // one keyspace, shared by every connection
  db.maxmemory = options.maxmemory ?? 0;
  db.policy = options.maxmemoryPolicy ?? 'noeviction';
  const pubsub = new PubSub();
  const password = options.password === undefined ? null : sha256(options.password);

  // Write commands waiting to go to the AOF and the replicas, in the order they took effect.
  const pending: Buffer[][] = [];
  db.onExpire = (key) => pending.push([Buffer.from('DEL'), Buffer.from(key, 'latin1')]);
  const flush = () => {
    if (pending.length === 0) return;
    const entries = pending.splice(0);
    // PUBLISH goes to replicas (for their subscribers) but not to the AOF, as in Redis.
    aof?.append(entries.filter((argv) => !isPublish(argv)));
    repl.feed(entries);
  };

  let aof: AppendOnlyFile | undefined;
  if (options.aof) {
    db.loading = true;
    const loaded = replayAof(options.aof.path, (argv) => dispatch(argv, db));
    db.loading = false;
    say(`loaded ${loaded.commands} commands from ${options.aof.path}`);
    if (loaded.truncatedBytes > 0) {
      say(`cut ${loaded.truncatedBytes} bytes of an incomplete command off the end of the AOF`);
    }
    aof = new AppendOnlyFile(options.aof.path, options.aof.fsync);
  }

  // Counters for INFO.
  const startedAt = Date.now();
  const connections = new Set<Connection>();
  let connectionsReceived = 0;
  let commandsProcessed = 0;

  const repl = new Replication(
    {
      port: () => (server.address() as net.AddressInfo | null)?.port ?? port,
      snapshot: () => snapshot(db),
      apply: (received, fullSync) => {
        if (fullSync) {
          db.clear();
          aof?.truncate();
        }
        // Expiry is paused while the primary's commands run: they must see the keys it saw.
        db.loading = true;
        for (const argv of received) {
          const name = argv[0]!.toString('latin1').toLowerCase();
          // A transaction's markers go to our own AOF too, so it stays whole there.
          if (name === 'multi' || name === 'exec') pending.push(argv);
          else if (name === 'publish') pubsub.publish(argv[1]!, argv[2]!);
          else pending.push(...aofEntries(argv, dispatch(argv, db), db));
        }
        db.loading = false;
        flush();
      },
      roleChanged: (replica) => {
        db.replica = replica;
      },
      log: say,
    },
    options.replBacklogSize,
  );

  /** Runs one client command: replication commands, the read-only rule, then the command table. */
  const execute = (name: string, argv: Buffer[], conn: Connection): RespValue => {
    const replication = repl.command(name, argv, conn);
    if (replication) return replication;
    if (repl.isReplica && commands.get(name)?.write) return READONLY;
    const reply = dispatch(argv, db);
    pending.push(...aofEntries(argv, reply, db));
    return reply;
  };

  const server = net.createServer((socket) => {
    const peer = `${socket.remoteAddress ?? 'unknown'}:${socket.remotePort ?? 0}`;
    const parser = new RespParser();
    const conn: Connection = { socket, listeningPort: 0 };
    connections.add(conn);
    connectionsReceived++;
    let authenticated = password === null;
    let bytesBeforeAuth = 0;
    // MULTI state: queued commands (null outside MULTI), whether queueing hit an error, WATCHes.
    const tx = { queue: null as Buffer[][] | null, failed: false, watch: new Watch() };
    const sub: Subscriber = {
      channels: new Set(),
      patterns: new Set(),
      deliver: (message) => socket.write(encode(message)),
    };
    const subscriptions = () => sub.channels.size + sub.patterns.size;
    say(`client connected: ${peer}`);

    /** One reply for each channel or pattern, as in Redis. */
    const subscribe = (name: string, kind: Kind, argv: Buffer[]): RespValue[] => {
      const reply = (target: RespValue) => array([bulk(name), target, integer(subscriptions())]);
      if (name.startsWith('p') ? name === 'psubscribe' : name === 'subscribe') {
        return argv.slice(1).map((n) => {
          pubsub.subscribe(sub, kind, n.toString('latin1'));
          return reply(bulk(n));
        });
      }
      const names =
        argv.length > 1 ? argv.slice(1).map((n) => n.toString('latin1')) : [...sub[kind]];
      if (names.length === 0) return [reply(NULL_BULK)];
      return names.map((n) => {
        pubsub.unsubscribe(sub, kind, n);
        return reply(bulk(Buffer.from(n, 'latin1')));
      });
    };

    /** AUTH [username] password. There is one user, `default`, as in Redis without ACLs. */
    const auth = (argv: Buffer[]): RespValue => {
      if (argv.length > 3) return error('ERR syntax error');
      if (password === null && argv.length === 2) {
        return error(
          'ERR AUTH <password> called without any password configured for the default user. Are you sure your configuration is correct?',
        );
      }
      const user = argv.length === 3 ? argv[1]!.toString() : 'default';
      // Equal-length hashes, compared in constant time: the reply's timing says nothing.
      const matches = password === null || timingSafeEqual(sha256(argv.at(-1)!), password);
      if (user !== 'default' || !matches) {
        return error('WRONGPASS invalid username-password pair or user is disabled.');
      }
      authenticated = true;
      return OK;
    };

    const perform = (name: string, argv: Buffer[]): RespValue | RespValue[] => {
      switch (name) {
        case 'auth':
          return auth(argv);
        case 'unwatch':
          db.unwatch(tx.watch);
          return OK;
        case 'subscribe':
        case 'unsubscribe':
          return subscribe(name, 'channels', argv);
        case 'psubscribe':
        case 'punsubscribe':
          return subscribe(name, 'patterns', argv);
        case 'publish':
          pending.push(argv);
          return integer(pubsub.publish(argv[1] as Buffer, argv[2] as Buffer));
        case 'info':
          return bulk(
            info(
              argv.slice(1).map((a) => a.toString()),
              {
                db,
                repl,
                pubsub,
                port: (server.address() as net.AddressInfo).port,
                aofEnabled: aof !== undefined,
                startedAt,
                connectedClients: [...connections].filter((c) => !c.replica).length,
                connectionsReceived,
                commandsProcessed,
              },
            ),
          );
        case 'pubsub':
          return pubsubCommand(pubsub, argv);
        case 'ping':
          if (subscriptions() > 0 && argv.length <= 2) {
            return array([bulk('pong'), bulk(argv[1] ?? Buffer.alloc(0))]);
          }
      }
      return execute(name, argv, conn);
    };

    /** Runs or queues one command, with Redis' transaction rules. */
    const run = (name: string, argv: Buffer[]): RespValue | RespValue[] => {
      const invalid = checkCommand(argv, SERVER_ARITY[name]);
      // As in Redis: evict before every command; if that fails, refuse those that add data.
      if (!invalid && !db.evict() && addsData(name, tx.queue)) return outOfMemory(name);
      if (tx.queue) {
        // Errors found while queueing make EXEC fail as a whole (EXECABORT).
        if (invalid && name === 'exec') {
          // A malformed EXEC ends the transaction at once, as in Redis.
          discard();
          const reason = (invalid.value as string).replace(/^ERR /, '');
          return error(`EXECABORT Transaction discarded because of: ${reason}`);
        }
        if (invalid) return ((tx.failed = true), invalid);
        // Became a replica after queueing writes: Redis refuses the EXEC whole.
        if (name === 'exec' && repl.isReplica && tx.queue.some(isWrite)) {
          discard();
          return error(`EXECABORT Transaction discarded because of: ${READONLY.value as string}`);
        }
        if (name === 'exec') return exec();
        if (name === 'discard') return discard();
        if (name === 'multi') return error('ERR MULTI calls can not be nested');
        if (name === 'watch') return error('ERR WATCH inside MULTI is not allowed');
        if (name === 'psync') return ((tx.failed = true), NOT_IN_MULTI);
        if (repl.isReplica && commands.get(name)?.write) return ((tx.failed = true), READONLY);
        tx.queue.push(argv);
        return QUEUED;
      }
      if (invalid) return invalid;
      if (subscriptions() > 0 && !SUBSCRIBED_OK.has(name)) {
        return error(
          `ERR Can't execute '${name}': only (P|S)SUBSCRIBE / (P|S)UNSUBSCRIBE / PING / QUIT / RESET are allowed in this context`,
        );
      }
      switch (name) {
        case 'multi':
          tx.queue = [];
          return OK;
        case 'exec':
          return error('ERR EXEC without MULTI');
        case 'discard':
          return error('ERR DISCARD without MULTI');
        case 'watch':
          for (const k of argv.slice(1)) db.watch(tx.watch, k.toString('latin1'));
          return OK;
        default:
          return perform(name, argv);
      }
    };

    const exec = (): RespValue => {
      const queue = tx.queue ?? [];
      const failed = tx.failed;
      const watchFailed = db.watchFailed(tx.watch);
      tx.queue = null;
      tx.failed = false;
      db.unwatch(tx.watch);
      if (failed) return EXECABORT;
      if (watchFailed) return array(null); // a watched key changed: nothing runs
      const start = pending.length;
      const replies = queue.flatMap((argv) =>
        perform(argv[0]!.toString('latin1').toLowerCase(), argv),
      );
      // Replicas and the AOF get the transaction whole or not at all, as in Redis.
      if (pending.length - start > 1) {
        pending.splice(start, 0, [Buffer.from('MULTI')]);
        pending.push([Buffer.from('EXEC')]);
      }
      return array(replies);
    };

    /** OOM; inside MULTI it also fails the transaction, and an EXEC ends it, as in Redis. */
    const outOfMemory = (name: string): RespValue => {
      if (!tx.queue) return OOM;
      if (name !== 'exec') return ((tx.failed = true), OOM);
      discard();
      return error(`EXECABORT Transaction discarded because of: ${OOM_MESSAGE}`);
    };

    const discard = (): RespValue => {
      tx.queue = null;
      tx.failed = false;
      db.unwatch(tx.watch);
      return OK;
    };

    socket.on('data', (chunk) => {
      if (!authenticated && (bytesBeforeAuth += chunk.length) > MAX_BYTES_BEFORE_AUTH) {
        socket.destroy();
        return;
      }
      let frames: RespValue[];
      try {
        frames = parser.feed(chunk);
      } catch (err) {
        // Like Redis: reply with a protocol error, then close, because the stream is out of sync.
        if (err instanceof RespProtocolError) {
          socket.end(encode({ type: 'error', value: `ERR Protocol error: ${err.message}` }));
          return;
        }
        throw err;
      }

      // Pipelining: answer every complete command from this chunk with a single write.
      const replies: Buffer[] = [];
      let badFrame = false;
      for (const frame of frames) {
        const argv = toArgv(frame);
        if (argv === null) {
          replies.push(
            encode({ type: 'error', value: 'ERR Protocol error: expected array of bulk strings' }),
          );
          badFrame = true;
          break;
        }
        if (argv.length === 0) continue; // empty inline line: Redis ignores it
        if (conn.replica) {
          repl.fromReplica(conn, argv); // a replica only sends acknowledgements; no replies
          continue;
        }
        const name = (argv[0] as Buffer).toString('latin1').toLowerCase();
        if (name === 'post' || name === 'host:') {
          // An HTTP request, perhaps from a web page: its body must not run as commands. As in Redis.
          say(`closed ${peer}: it sent an HTTP request`);
          flush(); // keep the writes that came before it
          socket.destroy(); // not end(), which would still read a body that arrives later
          return;
        }
        if (!authenticated && name !== 'auth') {
          // Unknown commands first, as in Redis: clients fall back from HELLO to AUTH on that error.
          replies.push(encode(checkCommand(argv, SERVER_ARITY[name]) ?? NOAUTH));
          continue;
        }
        if (name === 'psync' && !tx.queue) {
          // Everything before this point goes into the stream first, so the snapshot and offset
          // include it; the replica's first bytes must be the PSYNC reply itself.
          flush();
          socket.write(Buffer.concat([...replies, repl.psync(argv, conn)]));
          replies.length = 0;
          continue;
        }
        commandsProcessed++;
        for (const reply of [run(name, argv)].flat()) replies.push(encode(reply));
      }

      // Log first, reply second: a client never hears OK for a write that is not in the file.
      flush();
      if (badFrame) socket.end(Buffer.concat(replies));
      else if (replies.length > 0) socket.write(Buffer.concat(replies));
    });

    socket.on('close', () => {
      connections.delete(conn);
      db.unwatch(tx.watch);
      for (const kind of ['channels', 'patterns'] as const) {
        for (const name of sub[kind]) pubsub.unsubscribe(sub, kind, name);
      }
      say(`client disconnected: ${peer}`);
    });
    socket.on('error', (err) => say(`socket error from ${peer}: ${err.message}`));
  });

  // Active expiry 10 times a second, as Redis does by default. unref: the timer alone does not
  // keep the process alive.
  const expiryTimer = setInterval(() => {
    db.activeExpireCycle();
    flush();
  }, 100).unref();
  server.on('close', () => {
    clearInterval(expiryTimer);
    repl.stop();
    aof?.close();
  });

  server.listen(port, host, () => {
    const { port: actual } = server.address() as net.AddressInfo;
    say(`redis-ts listening on port ${actual}`);
    if (options.replicaOf) repl.follow(options.replicaOf.host, options.replicaOf.port);
  });
  return server;
}

// Start listening only when this file is run directly (not when imported by tests).
// Settings come from the environment: PORT, APPENDONLY=yes, AOF_PATH, APPENDFSYNC,
// REPLICAOF="host port", MAXMEMORY (like 100mb), MAXMEMORY_POLICY and REQUIREPASS.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const { PORT, APPENDONLY, AOF_PATH = 'appendonly.aof', APPENDFSYNC = 'everysec' } = process.env;
  const { MAXMEMORY = '0', MAXMEMORY_POLICY = 'noeviction' } = process.env;
  if (!FSYNC_POLICIES.includes(APPENDFSYNC as FsyncPolicy)) {
    throw new Error(`APPENDFSYNC must be one of ${FSYNC_POLICIES.join(', ')}`);
  }
  const maxmemory = parseBytes(MAXMEMORY);
  if (maxmemory === null) throw new Error('MAXMEMORY must be a size such as 100mb, or 0');
  if (!EVICTION_POLICIES.includes(MAXMEMORY_POLICY as EvictionPolicy)) {
    throw new Error(`MAXMEMORY_POLICY must be one of ${EVICTION_POLICIES.join(', ')}`);
  }
  const [primaryHost, primaryPort] = process.env.REPLICAOF?.split(' ') ?? [];
  startServer({
    port: PORT === undefined ? DEFAULT_PORT : Number(PORT),
    aof: APPENDONLY === 'yes' ? { path: AOF_PATH, fsync: APPENDFSYNC as FsyncPolicy } : undefined,
    replicaOf:
      primaryHost && primaryPort ? { host: primaryHost, port: Number(primaryPort) } : undefined,
    maxmemory,
    maxmemoryPolicy: MAXMEMORY_POLICY as EvictionPolicy,
    password: process.env.REQUIREPASS || undefined, // empty means none, as in Redis
  });
}

function sha256(data: string | Buffer): Buffer {
  return createHash('sha256').update(data).digest();
}

const commandName = (argv: Buffer[]) => argv[0]!.toString('latin1').toLowerCase();
const isPublish = (argv: Buffer[]) => commandName(argv) === 'publish';
const isWrite = (argv: Buffer[]) => commands.get(commandName(argv))?.write === true;

/** True if the command can add data: one marked denyoom, or an EXEC that queued one. */
function addsData(name: string, queue: Buffer[][] | null): boolean {
  const denyoom = (n: string) => commands.get(n)?.denyoom === true;
  if (name === 'exec') {
    return queue?.some((argv) => denyoom(argv[0]!.toString('latin1').toLowerCase())) ?? false;
  }
  return denyoom(name);
}

/** PUBSUB CHANNELS [pattern] | NUMSUB [channel ...] | NUMPAT. */
function pubsubCommand(pubsub: PubSub, argv: Buffer[]): RespValue {
  const subcommand = (argv[1] as Buffer).toString();
  const args = argv.slice(2).map((a) => a.toString('latin1'));
  // Redis words these two arity errors differently.
  switch (subcommand.toLowerCase()) {
    case 'channels':
      if (args.length > 1) {
        return error(
          `ERR unknown subcommand or wrong number of arguments for '${subcommand}'. Try PUBSUB HELP.`,
        );
      }
      return array(pubsub.channels(args[0]).map((c) => bulk(Buffer.from(c, 'latin1'))));
    case 'numsub':
      return array(
        args.flatMap((c) => [bulk(Buffer.from(c, 'latin1')), integer(pubsub.numsub(c))]),
      );
    case 'numpat':
      return args.length > 0
        ? error(`ERR wrong number of arguments for 'pubsub|numpat' command`)
        : integer(pubsub.numpat());
    default:
      return error(`ERR unknown subcommand '${subcommand}'. Try PUBSUB HELP.`);
  }
}
