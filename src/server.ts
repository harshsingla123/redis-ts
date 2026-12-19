import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { aofEntries, commands, dispatch } from './commands/index.js';
import { AppendOnlyFile, FSYNC_POLICIES, replayAof, type FsyncPolicy } from './persistence/aof.js';
import { Replication, type Connection } from './replication/replication.js';
import { snapshot } from './replication/snapshot.js';
import { Keyspace } from './store/keyspace.js';
import {
  RespParser,
  RespProtocolError,
  encode,
  error,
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
}

const READONLY = error("READONLY You can't write against a read only replica.");

/**
 * Starts the TCP server. Each connection gets its own RESP parser, because a command can be split
 * across several `data` events and each client's partial bytes must be kept apart.
 */
export function startServer(options: ServerOptions = {}): net.Server {
  const { port = DEFAULT_PORT, host, log = true } = options;
  const say = log ? console.log : () => {};
  const db = new Keyspace(); // one keyspace, shared by every connection

  // Write commands waiting to go to the AOF and the replicas, in the order they took effect.
  const pending: Buffer[][] = [];
  db.onExpire = (key) => pending.push([Buffer.from('DEL'), Buffer.from(key, 'latin1')]);
  const flush = () => {
    if (pending.length === 0) return;
    const entries = pending.splice(0);
    aof?.append(entries);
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
        for (const argv of received) pending.push(...aofEntries(argv, dispatch(argv, db), db));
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
    say(`client connected: ${peer}`);

    socket.on('data', (chunk) => {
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
        if (name === 'psync') {
          // Everything before this point goes into the stream first, so the snapshot and offset
          // include it; the replica's first bytes must be the PSYNC reply itself.
          flush();
          socket.write(Buffer.concat([...replies, repl.psync(argv, conn)]));
          replies.length = 0;
          continue;
        }
        replies.push(encode(execute(name, argv, conn)));
      }

      // Log first, reply second: a client never hears OK for a write that is not in the file.
      flush();
      if (badFrame) socket.end(Buffer.concat(replies));
      else if (replies.length > 0) socket.write(Buffer.concat(replies));
    });

    socket.on('close', () => say(`client disconnected: ${peer}`));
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
// Settings come from the environment: PORT, APPENDONLY=yes, AOF_PATH, APPENDFSYNC, and
// REPLICAOF="host port".
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const { PORT, APPENDONLY, AOF_PATH = 'appendonly.aof', APPENDFSYNC = 'everysec' } = process.env;
  if (!FSYNC_POLICIES.includes(APPENDFSYNC as FsyncPolicy)) {
    throw new Error(`APPENDFSYNC must be one of ${FSYNC_POLICIES.join(', ')}`);
  }
  const [primaryHost, primaryPort] = process.env.REPLICAOF?.split(' ') ?? [];
  startServer({
    port: PORT === undefined ? DEFAULT_PORT : Number(PORT),
    aof: APPENDONLY === 'yes' ? { path: AOF_PATH, fsync: APPENDFSYNC as FsyncPolicy } : undefined,
    replicaOf:
      primaryHost && primaryPort ? { host: primaryHost, port: Number(primaryPort) } : undefined,
  });
}
