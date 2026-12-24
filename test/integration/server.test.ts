import { once } from 'node:events';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../../src/server.js';

let server: net.Server;
let port: number;

beforeAll(async () => {
  server = startServer({ port: 0, host: '127.0.0.1', log: false }); // port 0 = any free port
  await once(server, 'listening');
  port = (server.address() as net.AddressInfo).port;
});

afterAll(() => {
  server.close();
});

/** Opens a connection, sends the chunks one by one, and collects the reply bytes. */
async function exchange(chunks: string[], expectedLength: number): Promise<string> {
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  let received = '';
  const done = new Promise<string>((resolve, reject) => {
    socket.on('data', (data) => {
      received += data.toString();
      if (received.length >= expectedLength) resolve(received);
    });
    socket.on('error', reject);
    socket.on('close', () => resolve(received));
  });
  for (const chunk of chunks) {
    socket.write(chunk);
    await new Promise((r) => setTimeout(r, 5)); // force separate TCP writes
  }
  const reply = await done;
  socket.destroy();
  return reply;
}

describe('server over TCP', () => {
  it('answers PING', async () => {
    expect(await exchange(['*1\r\n$4\r\nPING\r\n'], 7)).toBe('+PONG\r\n');
  });

  it('answers a command split across several writes', async () => {
    const reply = await exchange(['*2\r\n$4\r\nEC', 'HO\r\n$5\r\nhel', 'lo\r\n'], 11);
    expect(reply).toBe('$5\r\nhello\r\n');
  });

  it('answers pipelined commands in order', async () => {
    const reply = await exchange(['*1\r\n$4\r\nPING\r\n*2\r\n$4\r\nECHO\r\n$1\r\nx\r\n'], 14);
    expect(reply).toBe('+PONG\r\n$1\r\nx\r\n');
  });

  it('accepts inline commands', async () => {
    expect(await exchange(['PING\r\n'], 7)).toBe('+PONG\r\n');
  });

  it('replies with a protocol error and closes the connection on bad input', async () => {
    const reply = await exchange(['*1\r\n$abc\r\n'], 1);
    expect(reply).toMatch(/^-ERR Protocol error/);
  });

  it.each([
    ['a POST', ['POST / HTTP/1.1\r\nHost: x\r\n\r\nSET web hacked\r\n']],
    ['a POST whose body arrives later', ['POST / HTTP/1.1\r\n', 'SET web hacked\r\n']],
    [
      'any other method, at its Host header',
      ['PUT / HTTP/1.1\r\nhost: x\r\n\r\nSET web hacked\r\n'],
    ],
  ])('closes the connection on %s, so a web page cannot run commands', async (_, chunks) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {}); // the server may reset the connection while we still write
    const closed = new Promise((resolve) => socket.on('close', resolve));
    socket.resume();
    for (const chunk of chunks) {
      socket.write(chunk);
      await new Promise((r) => setTimeout(r, 20)); // force separate TCP writes
    }
    await closed;
    expect(await exchange(['GET web\r\n'], 5)).toBe('$-1\r\n');
  });
});

describe('string commands over TCP', () => {
  it('SET then GET, pipelined, with a 64-bit INCR reply', async () => {
    const reply = await exchange(
      [
        '*3\r\n$3\r\nSET\r\n$3\r\nkey\r\n$5\r\nhello\r\n' +
          '*2\r\n$3\r\nGET\r\n$3\r\nkey\r\n' +
          '*3\r\n$3\r\nSET\r\n$1\r\nn\r\n$19\r\n9223372036854775806\r\n' +
          '*2\r\n$4\r\nINCR\r\n$1\r\nn\r\n',
      ],
      43,
    );
    expect(reply).toBe('+OK\r\n$5\r\nhello\r\n+OK\r\n:9223372036854775807\r\n');
  });
});

describe('sorted sets over TCP', () => {
  it('ZADD then ZRANGE WITHSCORES', async () => {
    const reply = await exchange(
      [
        '*6\r\n$4\r\nZADD\r\n$5\r\nboard\r\n$2\r\n50\r\n$3\r\nann\r\n$3\r\n7.5\r\n$3\r\nbob\r\n' +
          '*5\r\n$6\r\nZRANGE\r\n$5\r\nboard\r\n$1\r\n0\r\n$2\r\n-1\r\n$10\r\nWITHSCORES\r\n',
      ],
      43,
    );
    expect(reply).toBe(':2\r\n*4\r\n$3\r\nbob\r\n$3\r\n7.5\r\n$3\r\nann\r\n$2\r\n50\r\n');
  });
});

describe('active expiry over TCP', () => {
  it('removes an expired key that nobody reads, so DBSIZE drops', async () => {
    // A server of its own, so keys from the other tests do not count.
    const own = startServer({ port: 0, host: '127.0.0.1', log: false });
    await once(own, 'listening');
    const ownPort = (own.address() as net.AddressInfo).port;
    const ask = async (command: string, expectedLength: number) => {
      const socket = net.connect(ownPort, '127.0.0.1');
      await once(socket, 'connect');
      socket.write(command);
      let received = '';
      while (received.length < expectedLength) received += String((await once(socket, 'data'))[0]);
      socket.destroy();
      return received;
    };
    try {
      expect(await ask('SET k v PX 50\r\nDBSIZE\r\n', 9)).toBe('+OK\r\n:1\r\n');
      await new Promise((r) => setTimeout(r, 400)); // several 100 ms expiry cycles
      expect(await ask('DBSIZE\r\n', 4)).toBe(':0\r\n'); // DBSIZE itself never checks expiry
    } finally {
      own.close();
    }
  });
});
