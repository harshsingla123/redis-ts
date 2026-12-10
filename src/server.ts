import net from 'node:net';
import { pathToFileURL } from 'node:url';

/** Port 6380, so a real Redis on 6379 can run next to this server for comparison tests. */
export const DEFAULT_PORT = 6380;

/**
 * Starts a TCP listener that only logs connections for now.
 */
export function startServer(port: number = DEFAULT_PORT): net.Server {
  const server = net.createServer((socket) => {
    const peer = `${socket.remoteAddress ?? 'unknown'}:${socket.remotePort ?? 0}`;
    console.log(`client connected: ${peer}`);

    // TODO: feed incoming chunks into a RespParser (src/protocol/resp.ts),
    //       dispatch each complete command (src/commands/index.ts),
    //       and write the encoded reply back to the socket.

    socket.on('close', () => console.log(`client disconnected: ${peer}`));
    socket.on('error', (err) => console.error(`socket error from ${peer}: ${err.message}`));
  });

  server.listen(port, () => console.log(`redis-ts listening on port ${port}`));
  return server;
}

// Start listening only when this file is run directly (not when imported by tests).
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  startServer(Number(process.env.PORT) || DEFAULT_PORT);
}
