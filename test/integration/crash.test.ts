import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RespParser, type RespValue } from '../../src/protocol/resp.js';

/*
 * Crash recovery with a real process: the server runs as a child with the AOF on, is killed with
 * SIGKILL (no chance to flush or clean up, like a crash or kill -9), then started again.
 */

let dir: string;
const children: ChildProcess[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redis-ts-crash-'));
});
afterEach(() => {
  for (const child of children) child.kill('SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Starts `src/server.ts` in its own process and resolves with the port it listens on. */
async function startProcess(fsync: string): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    env: {
      ...process.env,
      PORT: '0',
      APPENDONLY: 'yes',
      AOF_PATH: path.join(dir, 'appendonly.aof'),
      APPENDFSYNC: fsync,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  // Keep reading stdout for the child's whole life: if the pipe closed, the server's next log line
  // would fail with EPIPE and crash it (on Linux; Windows does not report it).
  const port = await new Promise<number>((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += String(chunk);
      const match = /listening on port (\d+)/.exec(output);
      if (match) resolve(Number(match[1]));
    });
    child.on('exit', () => reject(new Error(`server exited before listening:\n${output}`)));
  });
  return { child, port };
}

async function kill(child: ChildProcess): Promise<void> {
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

/** A tiny client: sends raw RESP and collects parsed replies as they arrive. */
async function connect(port: number) {
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  const parser = new RespParser();
  const replies: RespValue[] = [];
  socket.on('data', (chunk) => replies.push(...parser.feed(chunk)));
  socket.on('error', () => {}); // the server is killed under it
  const send = (...args: string[]) =>
    socket.write(
      `*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`,
    );
  const waitFor = async (count: number) => {
    while (replies.length < count) await new Promise((r) => setTimeout(r, 5));
  };
  return { socket, replies, send, waitFor };
}

describe('crash recovery', () => {
  it('keeps every write that was acknowledged before a kill -9', { timeout: 30_000 }, async () => {
    const first = await startProcess('always');
    const client = await connect(first.port);
    client.send('SET', 'greeting', 'hello');
    client.send('RPUSH', 'jobs', 'a', 'b');
    client.send('ZADD', 'board', '10', 'ann');
    client.send('SET', 'session', 'v', 'EX', '3600');
    await client.waitFor(4);

    // A long stream of increments, killed part way through.
    const total = 5_000;
    for (let i = 0; i < total; i++) client.send('INCR', 'counter');
    await client.waitFor(4 + 1_000);
    await kill(first.child);
    const acknowledged = client.replies.length - 4;
    client.socket.destroy();

    const second = await startProcess('always');
    const check = await connect(second.port);
    check.send('GET', 'greeting');
    check.send('LRANGE', 'jobs', '0', '-1');
    check.send('ZSCORE', 'board', 'ann');
    check.send('TTL', 'session');
    check.send('GET', 'counter');
    await check.waitFor(5);
    const [greeting, jobs, score, ttl, counter] = check.replies;
    expect(greeting).toEqual({ type: 'bulk', value: Buffer.from('hello') });
    expect(jobs).toEqual({
      type: 'array',
      value: [
        { type: 'bulk', value: Buffer.from('a') },
        { type: 'bulk', value: Buffer.from('b') },
      ],
    });
    expect(score).toEqual({ type: 'bulk', value: Buffer.from('10') });
    expect(ttl?.type === 'integer' && ttl.value > 3500).toBe(true); // not reset, not lost

    // Every acknowledged INCR survived; a few more may have been logged but not yet answered.
    const recovered = counter?.type === 'bulk' ? Number(counter.value?.toString()) : NaN;
    expect(recovered).toBeGreaterThanOrEqual(acknowledged);
    expect(recovered).toBeLessThanOrEqual(total);
    check.socket.destroy();
    await kill(second.child);
  });
});
