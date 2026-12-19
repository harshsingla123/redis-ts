import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer, type ServerOptions } from '../../src/server.js';
import { Client, show, type Shown } from '../diff/harness.js';

/*
 * Replication over real TCP between servers in this process. Link failures go through a proxy
 * the test can cut, which also records whether the primary answered PSYNC with +FULLRESYNC
 * (full copy) or +CONTINUE (only the missing bytes).
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  // Newest first: replicas and proxies go before the primaries they connect to.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function node(options: ServerOptions = {}) {
  const server = startServer({ port: 0, host: '127.0.0.1', log: false, ...options });
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  const client = await Client.connect(port);
  const stop = async () => {
    client.close();
    server.close();
    await once(server, 'close');
  };
  cleanups.push(stop);
  const run = async (...args: string[]): Promise<Shown> => show(await client.send(args));
  return { port, run, stop };
}

type Node = Awaited<ReturnType<typeof node>>;

async function proxy(target: number) {
  let open = true;
  let fromTarget = '';
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    if (!open) {
      client.destroy();
      return;
    }
    const upstream = net.connect(target, '127.0.0.1');
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => {
        client.destroy();
        upstream.destroy();
        sockets.delete(socket);
      });
    }
    upstream.on('data', (data: Buffer) => (fromTarget += data.toString('latin1')));
    client.pipe(upstream);
    upstream.pipe(client);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const cut = () => {
    open = false;
    for (const socket of sockets) socket.destroy();
  };
  cleanups.push(async () => {
    cut();
    server.close();
    await once(server, 'close');
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    cut,
    restore: () => (open = true),
    /** How many times the primary has sent `text` through this proxy. */
    count: (text: string) => fromTarget.split(text).length - 1,
  };
}

async function until(what: string, check: () => Promise<boolean>, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** ROLE's offset: the second item for a primary, the fifth for a replica. */
async function offset(n: Node): Promise<number> {
  const role = (await n.run('ROLE')) as Shown[];
  return Number((role[0] === '$master' ? role[1] : role[4])!.slice(1));
}

/** Waits until the replica is connected and has applied everything the primary has sent. */
async function synced(replica: Node, primary: Node): Promise<void> {
  await until('the replica has caught up', async () => {
    const role = (await replica.run('ROLE')) as Shown[];
    return role[3] === '$connected' && (await offset(replica)) === (await offset(primary));
  });
}

describe('replication', () => {
  it('copies existing data, then streams every write', async () => {
    const primary = await node();
    await primary.run('SET', 'before', 'sync');
    await primary.run('ZADD', 'z', '1', 'a', '2', 'b');
    await primary.run('SET', 'ttl', 'v', 'EX', '100');

    const replica = await node();
    await replica.run('SET', 'stale', 'data'); // a full resync replaces this
    expect(await replica.run('REPLICAOF', '127.0.0.1', String(primary.port))).toBe('+OK');
    await synced(replica, primary);
    expect(await replica.run('GET', 'before')).toBe('$sync');
    expect(await replica.run('ZRANGE', 'z', '0', '-1', 'WITHSCORES')).toEqual([
      '$a',
      '$1',
      '$b',
      '$2',
    ]);
    expect(await replica.run('TTL', 'ttl')).toBe(':100');
    expect(await replica.run('EXISTS', 'stale')).toBe(':0');

    await primary.run('RPUSH', 'l', 'x', 'y');
    await primary.run('HSET', 'h', 'f', 'v');
    await primary.run('INCR', 'n');
    await primary.run('PEXPIRE', 'before', '500000');
    await primary.run('DEL', 'z');
    await synced(replica, primary);
    expect(await replica.run('LRANGE', 'l', '0', '-1')).toEqual(['$x', '$y']);
    expect(await replica.run('HGET', 'h', 'f')).toBe('$v');
    expect(await replica.run('GET', 'n')).toBe('$1');
    expect(await replica.run('TTL', 'before')).toBe(':500');
    expect(await replica.run('EXISTS', 'z')).toBe(':0');

    expect(await replica.run('ROLE')).toEqual([
      '$slave',
      '$127.0.0.1',
      `:${primary.port}`,
      '$connected',
      `:${await offset(primary)}`,
    ]);
    await until('the primary has an acknowledgement', async () => {
      const [, , replicas] = (await primary.run('ROLE')) as [Shown, Shown, Shown[][]];
      return replicas[0]?.[2] === `$${await offset(primary)}`;
    });
    expect(((await primary.run('ROLE')) as Shown[])[2]).toEqual([
      ['$127.0.0.1', `$${replica.port}`, `$${await offset(primary)}`],
    ]);
  });

  it('refuses writes on a replica, but not reads', async () => {
    const primary = await node();
    const replica = await node();
    await replica.run('REPLICAOF', '127.0.0.1', String(primary.port));
    await primary.run('SET', 'k', 'v');
    await synced(replica, primary);
    expect(await replica.run('SET', 'k', 'other')).toBe(
      "-READONLY You can't write against a read only replica.",
    );
    expect(await replica.run('INCR', 'n')).toMatch(/^-READONLY/);
    expect(await replica.run('GET', 'k')).toBe('$v');
    expect(await replica.run('REPLICAOF', '127.0.0.1', String(primary.port))).toBe(
      '+OK Already connected to specified master',
    );
    expect(await replica.run('REPLICAOF', '127.0.0.1', 'x')).toBe(
      '-ERR value is not an integer or out of range',
    );
  });

  it('expires keys on the primary only, which sends DEL to its replicas', async () => {
    const primary = await node();
    const replica = await node();
    await replica.run('REPLICAOF', '127.0.0.1', String(primary.port));
    await primary.run('SET', 'short', 'v', 'PX', '200');
    await synced(replica, primary);
    expect(await replica.run('DBSIZE')).toBe(':1');
    // Active expiry on the primary deletes it and the DEL reaches the replica, with no reads.
    await until('the replica has no keys', async () => (await replica.run('DBSIZE')) === ':0');
  });

  it('continues partially after a dropped link, sending only what was missed', async () => {
    const primary = await node();
    const link = await proxy(primary.port);
    const replica = await node();
    await primary.run('SET', 'a', '1');
    await replica.run('REPLICAOF', '127.0.0.1', String(link.port));
    await synced(replica, primary);
    expect(link.count('+FULLRESYNC')).toBe(1);

    link.cut();
    await until('the replica sees the link is down', async () => {
      const role = (await replica.run('ROLE')) as Shown[];
      return role[3] !== '$connected';
    });
    await primary.run('SET', 'a', '2');
    await primary.run('RPUSH', 'missed', 'x', 'y');
    link.restore();

    await synced(replica, primary);
    expect(link.count('+CONTINUE')).toBe(1);
    expect(link.count('+FULLRESYNC')).toBe(1); // no second full copy
    expect(await replica.run('GET', 'a')).toBe('$2');
    expect(await replica.run('LRANGE', 'missed', '0', '-1')).toEqual(['$x', '$y']);
  });

  it('falls back to a full resync when the backlog no longer holds what was missed', async () => {
    const primary = await node({ replBacklogSize: 64 });
    const link = await proxy(primary.port);
    const replica = await node();
    await replica.run('REPLICAOF', '127.0.0.1', String(link.port));
    await synced(replica, primary);

    link.cut();
    await until('the replica sees the link is down', async () => {
      const role = (await replica.run('ROLE')) as Shown[];
      return role[3] !== '$connected';
    });
    await primary.run('SET', 'big', 'x'.repeat(200)); // more than the 64-byte backlog
    link.restore();

    await synced(replica, primary);
    expect(link.count('+FULLRESYNC')).toBe(2);
    expect(link.count('+CONTINUE')).toBe(0);
    expect(await replica.run('GET', 'big')).toBe(`$${'x'.repeat(200)}`);
  });

  it('after a promotion, the other replica and the old primary continue partially', async () => {
    const a = await node();
    const b = await node();
    const toB = await proxy(b.port);
    const c = await node();
    await a.run('SET', 'k', '1');
    await b.run('REPLICAOF', '127.0.0.1', String(a.port));
    await c.run('REPLICAOF', '127.0.0.1', String(a.port));
    await synced(b, a);
    await synced(c, a);

    // a fails over to b: b is promoted, c and a follow b.
    expect(await b.run('REPLICAOF', 'NO', 'ONE')).toBe('+OK');
    expect(((await b.run('ROLE')) as Shown[])[0]).toBe('$master');
    await c.run('REPLICAOF', '127.0.0.1', String(toB.port));
    await a.run('REPLICAOF', '127.0.0.1', String(toB.port));
    await b.run('SET', 'k', '2');
    await synced(c, b);
    await synced(a, b);

    expect(toB.count('+CONTINUE')).toBe(2);
    expect(toB.count('+FULLRESYNC')).toBe(0);
    expect(await c.run('GET', 'k')).toBe('$2');
    expect(await a.run('GET', 'k')).toBe('$2');
    expect(await a.run('SET', 'k', '3')).toMatch(/^-READONLY/);
  });

  it('a replica can have replicas of its own', async () => {
    const a = await node();
    const b = await node();
    const c = await node();
    await b.run('REPLICAOF', '127.0.0.1', String(a.port));
    await synced(b, a);
    await c.run('REPLICAOF', '127.0.0.1', String(b.port));
    await a.run('SET', 'chain', 'ok');
    await synced(c, a);
    expect(await c.run('GET', 'chain')).toBe('$ok');
  });

  it("passes PUBLISH on to a replica's subscribers, but not to the AOF", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redis-ts-pub-'));
    cleanups.unshift(() => Promise.resolve(fs.rmSync(dir, { recursive: true, force: true })));
    const aof = { path: path.join(dir, 'appendonly.aof'), fsync: 'always' as const };
    const primary = await node({ aof });
    const replica = await node();
    await replica.run('REPLICAOF', '127.0.0.1', String(primary.port));
    await synced(replica, primary);
    const subscriber = await Client.connect(replica.port);
    cleanups.push(() => Promise.resolve(subscriber.close()));
    await subscriber.send(['SUBSCRIBE', 'news']);

    expect(await primary.run('PUBLISH', 'news', 'hi')).toBe(':0'); // no subscriber on the primary
    await primary.run('SET', 'k', 'v');
    await synced(replica, primary);
    expect((await subscriber.pushed()).map(show)).toEqual([['$message', '$news', '$hi']]);
    expect(fs.readFileSync(aof.path, 'latin1')).not.toMatch(/PUBLISH/i);
  });

  it('aborts an EXEC whose queued writes the server, now a replica, may not run', async () => {
    const primary = await node();
    const other = await node();
    expect(await other.run('MULTI')).toBe('+OK');
    expect(await other.run('SET', 'k', 'v')).toBe('+QUEUED');
    const admin = await Client.connect(other.port);
    cleanups.push(() => Promise.resolve(admin.close()));
    await admin.send(['REPLICAOF', '127.0.0.1', String(primary.port)]);

    expect(await other.run('EXEC')).toBe(
      "-EXECABORT Transaction discarded because of: READONLY You can't write against a read only replica.",
    );
    expect(await other.run('EXEC')).toBe('-ERR EXEC without MULTI');
    expect(await other.run('GET', 'k')).toBe('$nil');
  });

  it("a replica's append-only file holds the primary's data, without what it had before", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redis-ts-repl-'));
    cleanups.unshift(() => Promise.resolve(fs.rmSync(dir, { recursive: true, force: true })));
    const aof = { path: path.join(dir, 'appendonly.aof'), fsync: 'always' as const };

    const primary = await node();
    await primary.run('SET', 'from', 'primary');
    const replica = await node({ aof });
    await replica.run('SET', 'mine', 'gone after the full resync');
    await replica.run('REPLICAOF', '127.0.0.1', String(primary.port));
    await synced(replica, primary);
    await primary.run('RPUSH', 'later', 'x');
    await synced(replica, primary);
    await replica.stop();
    cleanups.pop(); // stopped already

    const restarted = await node({ aof });
    expect(await restarted.run('GET', 'from')).toBe('$primary');
    expect(await restarted.run('LRANGE', 'later', '0', '-1')).toEqual(['$x']);
    expect(await restarted.run('EXISTS', 'mine')).toBe(':0');
  });

  it('refuses an RDB file from a real Redis primary and keeps its data', async () => {
    // A stand-in for real Redis: answers the handshake, then sends an RDB snapshot.
    const fake = net.createServer((socket) => {
      let step = 0;
      socket.on('data', () => {
        step++;
        if (step <= 3) socket.write(step === 1 ? '+PONG\r\n' : '+OK\r\n');
        else socket.write(`+FULLRESYNC ${'a'.repeat(40)} 0\r\n$9\r\nREDIS0011`);
      });
      socket.on('error', () => {});
    });
    fake.listen(0, '127.0.0.1');
    await once(fake, 'listening');
    cleanups.push(async () => {
      fake.close();
      await once(fake, 'close');
    });

    const replica = await node();
    await replica.run('SET', 'keep', 'me');
    await replica.run('REPLICAOF', '127.0.0.1', String((fake.address() as net.AddressInfo).port));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await replica.run('GET', 'keep')).toBe('$me');
    expect(((await replica.run('ROLE')) as Shown[])[3]).not.toBe('$connected');
  });
});
