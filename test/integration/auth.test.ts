import { once } from 'node:events';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer } from '../../src/server.js';
import { Client, show } from '../diff/harness.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(password?: string) {
  const server = startServer({ port: 0, host: '127.0.0.1', log: false, password });
  await once(server, 'listening');
  cleanups.push(async () => {
    server.close();
    await once(server, 'close');
  });
  const port = (server.address() as net.AddressInfo).port;
  const connect = async () => {
    const client = await Client.connect(port);
    cleanups.push(() => client.close());
    return async (...args: string[]) => show(await client.send(args));
  };
  return { port, connect };
}

describe('AUTH', () => {
  it('refuses every command until the password is right', async () => {
    const { connect } = await start('secret');
    const run = await connect();
    for (const command of [
      ['PING'],
      ['GET', 'k'],
      ['MULTI'],
      ['SUBSCRIBE', 'c'],
      ['INFO'],
      ['PSYNC', '?', '-1'],
      ['REPLICAOF', '127.0.0.1', '1'],
    ]) {
      expect(await run(...command)).toMatch(/NOAUTH Authentication required\./);
    }
    expect(await run('HELLO', '3', 'AUTH', 'default', 'secret')).toMatch(/ERR unknown command/);
    for (const wrong of [['nope'], [''], ['default', 'nope'], ['someone', 'secret']]) {
      expect(await run('AUTH', ...wrong)).toMatch(/WRONGPASS/);
    }
    expect(await run('AUTH', 'default', 'secret', 'x')).toMatch(/ERR syntax error/);
    expect(await run('PING')).toMatch(/NOAUTH/);

    expect(await run('AUTH', 'secret')).toMatch(/OK/);
    expect(await run('PING')).toMatch(/PONG/);
  });

  it('accepts the default user, for one connection only', async () => {
    const { connect } = await start('secret');
    const run = await connect();
    expect(await run('AUTH', 'default', 'secret')).toMatch(/OK/);
    expect(await run('SET', 'k', 'v')).toMatch(/OK/);
    expect(await (await connect())('GET', 'k')).toMatch(/NOAUTH/);
  });

  it('without a password, answers as Redis does', async () => {
    const run = await (await start()).connect();
    expect(await run('AUTH', 'x')).toMatch(/ERR AUTH <password> called without any password/);
    expect(await run('AUTH', 'default', 'x')).toMatch(/OK/);
    expect(await run('PING')).toMatch(/PONG/);
  });

  it('survives strangers sending huge or deeply nested input', async () => {
    const { port, connect } = await start('secret');
    for (const input of ['*1\r\n'.repeat(16_000), '$500000000\r\n' + 'x'.repeat(200_000)]) {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {}); // the server may reset it
      socket.resume();
      const closed = new Promise((resolve) => socket.on('close', resolve));
      socket.write(input);
      await closed;
    }
    expect(await (await connect())('AUTH', 'secret')).toMatch(/OK/);
  });
});
