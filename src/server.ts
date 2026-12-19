import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { dispatch } from './commands/index.js';
import { Keyspace } from './store/keyspace.js';
import { RespParser, RespProtocolError, encode, type RespValue } from './protocol/resp.js';

/** Port 6380, so a real Redis on 6379 can run next to this server for comparison tests. */
export const DEFAULT_PORT = 6380;

export interface ServerOptions {
  port?: number;
  host?: string;
  /** Log connections and errors to the console (default true). Tests turn this off. */
  log?: boolean;
}

/**
 * Starts the TCP server. Each connection gets its own RESP parser, because a command can be split
 * across several `data` events and each client's partial bytes must be kept apart.
 */
export function startServer(options: ServerOptions = {}): net.Server {
  const { port = DEFAULT_PORT, host, log = true } = options;
  const say = log ? console.log : () => {};
  const db = new Keyspace(); // one keyspace, shared by every connection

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
      for (const frame of frames) {
        const argv = toArgv(frame);
        if (argv === null) {
          replies.push(
            encode({ type: 'error', value: 'ERR Protocol error: expected array of bulk strings' }),
          );
          socket.end(Buffer.concat(replies));
          return;
        }
        if (argv.length === 0) continue; // empty inline line: Redis ignores it
        replies.push(encode(dispatch(argv, db)));
      }
      if (replies.length > 0) socket.write(Buffer.concat(replies));
    });

    socket.on('close', () => say(`client disconnected: ${peer}`));
    socket.on('error', (err) => say(`socket error from ${peer}: ${err.message}`));
  });

  // Active expiry 10 times a second, as Redis does by default. unref: the timer alone does not
  // keep the process alive.
  const expiryTimer = setInterval(() => db.activeExpireCycle(), 100).unref();
  server.on('close', () => clearInterval(expiryTimer));

  server.listen(port, host, () => say(`redis-ts listening on port ${port}`));
  return server;
}

/** A client command must be an array of (non-null) bulk strings. Returns null otherwise. */
function toArgv(frame: RespValue): Buffer[] | null {
  if (frame.type !== 'array' || frame.value === null) return null;
  const argv: Buffer[] = [];
  for (const item of frame.value) {
    if (item.type !== 'bulk' || item.value === null) return null;
    argv.push(item.value);
  }
  return argv;
}

// Start listening only when this file is run directly (not when imported by tests).
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  startServer({ port: Number(process.env.PORT) || DEFAULT_PORT });
}
