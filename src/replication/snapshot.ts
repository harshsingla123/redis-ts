import { formatScore } from '../commands/index.js';
import { Deque } from '../datatypes/deque.js';
import { SortedSet } from '../datatypes/skiplist.js';
import type { Keyspace } from '../store/keyspace.js';

/** Elements per command, so a huge collection does not become one enormous command. */
const CHUNK = 1000;

/**
 * The whole keyspace as commands that rebuild it: what a primary sends a replica in a full
 * resynchronisation (see docs/adr/0002). Expired keys not deleted yet are included with their
 * expiry time; the primary sends a DEL for each when it deletes it.
 */
export function snapshot(db: Keyspace): Buffer[][] {
  const commands: Buffer[][] = [];
  const add = (name: string, k: Buffer, items: Buffer[]) => {
    for (let i = 0; i < items.length; i += CHUNK) {
      commands.push([Buffer.from(name), k, ...items.slice(i, i + CHUNK)]);
    }
  };
  const bytes = (s: string) => Buffer.from(s, 'latin1');

  for (const [key, value, expiresAt] of db.entries()) {
    const k = bytes(key);
    if (Buffer.isBuffer(value)) {
      commands.push([Buffer.from('SET'), k, value]);
    } else if (value instanceof Deque) {
      add('RPUSH', k, [...(value as Deque<Buffer>)]);
    } else if (value instanceof Map) {
      add(
        'HSET',
        k,
        [...(value as Map<string, Buffer>)].flatMap(([f, v]) => [bytes(f), v]),
      );
    } else if (value instanceof Set) {
      add('SADD', k, [...(value as Set<string>)].map(bytes));
    } else if (value instanceof SortedSet) {
      const members = value.rangeByRank(0, value.size - 1);
      add(
        'ZADD',
        k,
        members.flatMap(([m, score]) => [Buffer.from(formatScore(score)), bytes(m)]),
      );
    } else {
      throw new Error(`snapshot: unknown value type for key ${JSON.stringify(key)}`);
    }
    if (expiresAt !== undefined) {
      commands.push([Buffer.from('PEXPIREAT'), k, Buffer.from(String(expiresAt))]);
    }
  }
  return commands;
}
