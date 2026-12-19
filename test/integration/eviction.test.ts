import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer, type ServerOptions } from '../../src/server.js';
import { Client, show, type Shown } from '../diff/harness.js';

/*
 * maxmemory over TCP. Real Redis counts memory differently, so these are not differential tests:
 * they check the rules (which commands are refused, what is evicted, what reaches the AOF).
 */

const OOM = "-OOM command not allowed when used memory > 'maxmemory'.";
const big = 'x'.repeat(100); // each key is about 170 estimated bytes

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function node(options: ServerOptions = {}) {
  const server = startServer({ port: 0, host: '127.0.0.1', log: false, ...options });
  await once(server, 'listening');
  const port = (server.address() as net.AddressInfo).port;
  const clients: Client[] = [];
  const connect = async () => {
    const client = await Client.connect(port);
    clients.push(client);
    return async (...args: string[]): Promise<Shown> => show(await client.send(args));
  };
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    for (const client of clients) client.close();
    server.close();
    await once(server, 'close');
  };
  cleanups.push(stop);
  return { run: await connect(), connect, stop };
}

describe('maxmemory', () => {
  it('noeviction refuses commands that add data, but not reads or deletes', async () => {
    const { run } = await node({ maxmemory: 1000 });
    const replies: Shown[] = [];
    for (let i = 0; i < 10; i++) replies.push(await run('SET', `k${i}`, big));
    expect(replies).toContain(OOM);
    const stored = replies.filter((r) => r === '+OK').length;
    expect(await run('DBSIZE')).toBe(`:${stored}`);

    expect(await run('GET', 'k0')).toBe(`$${big}`);
    expect(await run('LPUSH', 'list', 'a')).toBe(OOM);
    expect(await run('EXPIRE', 'k0', '100')).toBe(':1'); // a write that adds nothing
    expect(await run('DEL', 'k0', 'k1')).toBe(':2');
    expect(await run('SET', 'k0', big)).toBe('+OK');
  });

  it('inside MULTI, OOM fails the transaction, and an EXEC is refused whole', async () => {
    const { run, connect } = await node({ maxmemory: 1000 });
    const other = await connect();
    expect(await run('MULTI')).toBe('+OK');
    expect(await run('SET', 'queued', 'v')).toBe('+QUEUED');
    for (let i = 0; (await other('SET', `k${i}`, big)) !== OOM; i++);

    expect(await run('EXEC')).toBe(`-EXECABORT Transaction discarded because of: ${OOM.slice(1)}`);
    expect(await run('EXEC')).toBe('-ERR EXEC without MULTI'); // the transaction is gone
    expect(await run('GET', 'queued')).toBe('$nil');

    expect(await run('MULTI')).toBe('+OK');
    expect(await run('SET', 'queued', 'v')).toBe(OOM);
    expect(await run('GET', 'k0')).toBe('+QUEUED');
    expect(await run('EXEC')).toBe('-EXECABORT Transaction discarded because of previous errors.');
  });

  it('allkeys-lru keeps the keys in use, and logs evictions to the AOF', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redis-ts-evict-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'appendonly.aof');

    const first = await node({
      maxmemory: 2000,
      maxmemoryPolicy: 'allkeys-lru',
      aof: { path: file, fsync: 'always' },
    });
    for (let i = 0; i < 50; i++) {
      expect(await first.run('SET', `k${i}`, big)).toBe('+OK');
      expect(await first.run('GET', 'k0')).toBe(`$${big}`); // k0 stays the most recent
    }
    const size = await first.run('DBSIZE');
    expect(Number((size as string).slice(1))).toBeLessThan(15);
    expect(await first.run('EXISTS', 'k1')).toBe(':0');
    await first.stop();

    // Without a limit, replaying the AOF gives the same keys: every eviction was logged as DEL.
    const second = await node({ aof: { path: file } });
    expect(await second.run('DBSIZE')).toBe(size);
    expect(await second.run('EXISTS', 'k0', 'k49', 'k1')).toBe(':2');
  });
});
