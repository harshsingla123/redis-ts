import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { aofEntries, dispatch } from './commands/index.js';
import { AppendOnlyFile, FSYNC_POLICIES, replayAof, type FsyncPolicy } from './persistence/aof.js';
import { Keyspace } from './store/keyspace.js';
import { RespParser, RespProtocolError, encode, toArgv, type RespValue } from './protocol/resp.js';

/** Port 6380, so a real Redis on 6379 can run next to this server for comparison tests. */
export const DEFAULT_PORT = 6380;

export interface ServerOptions {
  port?: number;
  host?: string;
  /** Log connections and errors to the console (default true). Tests turn this off. */
  log?: boolean;
  /** Persist writes to an append-only file, replayed at startup. Off by default, as in Redis. */
  aof?: { path: string; fsync?: FsyncPolicy };
}

/**
 * Starts the TCP server. Each connection gets its own RESP parser, because a command can be split
 * across several `data` events and each client's partial bytes must be kept apart.
 */
export function startServer(options: ServerOptions = {}): net.Server {
  const { port = DEFAULT_PORT, host, log = true } = options;
  const say = log ? console.log : () => {};
  const db = new Keyspace(); // one keyspace, shared by every connection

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

  const server = net.createServer((socket) => {
    const peer = `${socket.remoteAddress ?? 'unknown'}:${socket.remotePort ?? 0}`;
    const parser = new RespParser();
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
      const toLog: Buffer[][] = [];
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
        const reply = dispatch(argv, db);
        if (aof) toLog.push(...aofEntries(argv, reply, db));
        replies.push(encode(reply));
      }

      // Log first, reply second: a client never hears OK for a write that is not in the file.
      aof?.append(toLog);
      if (badFrame) socket.end(Buffer.concat(replies));
      else if (replies.length > 0) socket.write(Buffer.concat(replies));
    });

    socket.on('close', () => say(`client disconnected: ${peer}`));
    socket.on('error', (err) => say(`socket error from ${peer}: ${err.message}`));
  });

  // Active expiry 10 times a second, as Redis does by default. unref: the timer alone does not
  // keep the process alive.
  const expiryTimer = setInterval(() => db.activeExpireCycle(), 100).unref();
  server.on('close', () => {
    clearInterval(expiryTimer);
    aof?.close();
  });

  server.listen(port, host, () => {
    const { port: actual } = server.address() as net.AddressInfo;
    say(`redis-ts listening on port ${actual}`);
  });
  return server;
}

// Start listening only when this file is run directly (not when imported by tests).
// Settings come from the environment: PORT, APPENDONLY=yes, AOF_PATH, APPENDFSYNC.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const { PORT, APPENDONLY, AOF_PATH = 'appendonly.aof', APPENDFSYNC = 'everysec' } = process.env;
  if (!FSYNC_POLICIES.includes(APPENDFSYNC as FsyncPolicy)) {
    throw new Error(`APPENDFSYNC must be one of ${FSYNC_POLICIES.join(', ')}`);
  }
  startServer({
    port: PORT === undefined ? DEFAULT_PORT : Number(PORT),
    aof: APPENDONLY === 'yes' ? { path: AOF_PATH, fsync: APPENDFSYNC as FsyncPolicy } : undefined,
  });
}
