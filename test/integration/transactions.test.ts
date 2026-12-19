import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RespParser, encode, toArgv } from '../../src/protocol/resp.js';
import { startServer, type ServerOptions } from '../../src/server.js';
import { Client, show, type Shown } from '../diff/harness.js';

/*
 * What the differential tests cannot see: a transaction must reach the AOF and the replicas
 * whole, so a crash or a dropped link never leaves half of one applied.
 */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function node(options: ServerOptions = {}) {
  const server = startServer({ port: 0, host: '127.0.0.1', log: false, ...options });
  await once(server, 'listening');
  const client = await Client.connect((server.address() as net.AddressInfo).port);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    client.close();
    server.close();
    await once(server, 'close');
  };
  cleanups.push(stop);
  return { run: async (...args: string[]): Promise<Shown> => show(await client.send(args)), stop };
}

async function until(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const command = (...args: string[]) =>
  encode({ type: 'array', value: args.map((a) => ({ type: 'bulk', value: Buffer.from(a) })) });

describe('transactions', () => {
  it('reach the AOF whole, and a transaction cut off by a crash is dropped at restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redis-ts-tx-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'appendonly.aof');

    const first = await node({ aof: { path: file, fsync: 'always' } });
    await first.run('MULTI');
    await first.run('SET', 'a', '1');
    await first.run('INCR', 'a');
    expect(await first.run('EXEC')).toEqual(['+OK', ':2']);
    await first.stop();
    const written = fs.readFileSync(file, 'latin1');
    expect(written).toBe(
      [command('MULTI'), command('SET', 'a', '1'), command('INCR', 'a'), command('EXEC')]
        .map((b) => b.toString('latin1'))
        .join(''),
    );

    // A crash after the transaction's first command reached the file, before its EXEC.
    fs.appendFileSync(file, Buffer.concat([command('MULTI'), command('SET', 'b', '1')]));
    const second = await node({ aof: { path: file } });
    expect(await second.run('GET', 'a')).toBe('$2');
    expect(await second.run('EXISTS', 'b')).toBe(':0');
    await second.stop();
    expect(fs.readFileSync(file, 'latin1')).toBe(written);
  });

  it('are applied by a replica only once their EXEC arrives', async () => {
    // A stand-in primary, so the test decides when each byte of the stream is sent.
    let stream: net.Socket | undefined;
    const primary = net.createServer((socket) => {
      const parser = new RespParser();
      socket.on('data', (chunk) => {
        for (const frame of parser.feed(chunk)) {
          const name = toArgv(frame)![0]!.toString().toLowerCase();
          if (name === 'ping') socket.write('+PONG\r\n');
          else if (name === 'replconf') socket.write('+OK\r\n');
          else if (name === 'psync') {
            socket.write(`+FULLRESYNC ${'a'.repeat(40)} 0\r\n$0\r\n`);
            stream = socket;
          }
        }
      });
      socket.on('error', () => {});
    });
    primary.listen(0, '127.0.0.1');
    await once(primary, 'listening');
    cleanups.push(async () => {
      stream?.destroy();
      primary.close();
      await once(primary, 'close');
    });

    const replica = await node({
      replicaOf: { host: '127.0.0.1', port: (primary.address() as net.AddressInfo).port },
    });
    await until('the replica has synced', () => Promise.resolve(stream !== undefined));
    stream!.write(Buffer.concat([command('SET', 'before', '1'), command('MULTI')]));
    stream!.write(command('SET', 'a', '1'));
    await until('the command before the transaction is applied', async () => {
      return (await replica.run('GET', 'before')) === '$1';
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await replica.run('GET', 'a')).toBe('$nil');

    stream!.write(Buffer.concat([command('SET', 'b', '1'), command('EXEC')]));
    await until('the transaction is applied', async () => (await replica.run('GET', 'b')) === '$1');
    expect(await replica.run('GET', 'a')).toBe('$1');
    // The offset counts the transaction only once it was applied: all of the stream by now.
    const role = (await replica.run('ROLE')) as Shown[];
    const sent = [
      command('SET', 'before', '1'),
      command('MULTI'),
      command('SET', 'a', '1'),
      command('SET', 'b', '1'),
      command('EXEC'),
    ].reduce((n, b) => n + b.length, 0);
    expect(role[4]).toBe(`:${sent}`);
  });
});
