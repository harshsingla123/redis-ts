import { once } from 'node:events';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { human } from '../../src/info.js';
import { startServer, type ServerOptions } from '../../src/server.js';
import { Client, show } from '../diff/harness.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function node(options: ServerOptions = {}) {
  const server = startServer({ port: 0, host: '127.0.0.1', log: false, ...options });
  await once(server, 'listening');
  const port = (server.address() as net.AddressInfo).port;
  const client = await Client.connect(port);
  cleanups.push(async () => {
    client.close();
    server.close();
    await once(server, 'close');
  });
  const run = async (...args: string[]) => show(await client.send(args));
  /** INFO's fields as a map, and the section headers in order. */
  const info = async (...sections: string[]) => {
    const text = ((await run('INFO', ...sections)) as string).slice(1);
    const fields = new Map<string, string>();
    for (const line of text.split('\r\n')) {
      const at = line.indexOf(':');
      if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1));
    }
    return { text, fields, headers: text.split('\r\n').filter((l) => l.startsWith('# ')) };
  };
  return { run, info, port };
}

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('INFO', () => {
  it('gives every section by default, and only those asked for otherwise', async () => {
    const { info, port } = await node();
    const all = await info();
    expect(all.headers).toEqual([
      '# Server',
      '# Clients',
      '# Memory',
      '# Persistence',
      '# Stats',
      '# Replication',
      '# Keyspace',
    ]);
    expect(all.text).toMatch(/^# Server\r\n(.+:.+\r\n)+\r\n# Clients\r\n/);
    expect(all.fields.get('tcp_port')).toBe(String(port));
    expect(all.fields.get('connected_clients')).toBe('1');
    expect(all.fields.get('role')).toBe('master');
    expect(all.fields.get('maxmemory_policy')).toBe('noeviction');

    expect((await info('memory', 'STATS')).headers).toEqual(['# Memory', '# Stats']);
    expect((await info('everything')).headers).toHaveLength(7);
    expect((await info('nosuchsection')).text).toBe('');
  });

  it('counts keys, commands, expired and evicted keys', async () => {
    const { run, info } = await node({ maxmemory: 1000, maxmemoryPolicy: 'allkeys-lru' });
    expect((await info('keyspace')).text).toBe('# Keyspace\r\n');

    await run('SET', 'a', '1');
    await run('SET', 'b', '1', 'PX', '1');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await run('GET', 'b'); // deleted now: expired
    for (let i = 0; i < 10; i++) await run('SET', `k${i}`, 'x'.repeat(100));

    const { fields } = await info();
    expect(fields.get('expired_keys')).toBe('1');
    expect(Number(fields.get('evicted_keys'))).toBeGreaterThan(0);
    expect(Number(fields.get('used_memory'))).toBeLessThanOrEqual(1000);
    expect(fields.get('maxmemory_human')).toBe('1000B');
    expect(Number(fields.get('total_commands_processed'))).toBeGreaterThanOrEqual(14);
    expect(fields.get('db0')).toMatch(/^keys=\d+,expires=0,avg_ttl=0$/);
  });

  it('shows both sides of replication', async () => {
    const primary = await node();
    const replica = await node({ replicaOf: { host: '127.0.0.1', port: primary.port } });
    await until(
      async () => (await replica.info('replication')).fields.get('master_link_status') === 'up',
    );
    const { fields } = await replica.info('replication');
    expect(fields.get('role')).toBe('slave');
    expect(fields.get('master_port')).toBe(String(primary.port));

    await until(
      async () => (await primary.info('replication')).fields.get('connected_slaves') === '1',
    );
    const ours = await primary.info('replication', 'clients');
    expect(ours.fields.get('slave0')).toMatch(/^ip=127\.0\.0\.1,port=\d+,state=online,offset=\d+$/);
    expect(ours.fields.get('connected_clients')).toBe('1'); // the replica is not a client
    expect(ours.fields.get('master_replid')).toBe(fields.get('master_replid'));
  });

  it('shows sizes the way Redis does', () => {
    expect(human(0)).toBe('0B');
    expect(human(1536)).toBe('1.50K');
    expect(human(100 * 1024 * 1024)).toBe('100.00M');
  });
});
