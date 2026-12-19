import type { PubSub } from './pubsub/pubsub.js';
import type { Replication } from './replication/replication.js';
import type { Keyspace } from './store/keyspace.js';

/** What INFO reports on, gathered by the server. */
export interface InfoSources {
  db: Keyspace;
  repl: Replication;
  pubsub: PubSub;
  port: number;
  aofEnabled: boolean;
  startedAt: number;
  connectedClients: number;
  connectionsReceived: number;
  commandsProcessed: number;
}

/**
 * INFO [section ...]: the server's state as `field:value` lines grouped under `# Section`
 * headers, as in Redis. No section, `all`, `everything` or `default` gives every section; names
 * are case-insensitive, and unknown ones give nothing.
 */
export function info(names: string[], s: InfoSources): string {
  const wanted = names.map((n) => n.toLowerCase());
  const every =
    wanted.length === 0 || wanted.some((n) => ['all', 'everything', 'default'].includes(n));
  const uptime = Math.floor((Date.now() - s.startedAt) / 1000);
  const rss = process.memoryUsage.rss();
  const sections: [string, () => (string | number)[][]][] = [
    [
      'Server',
      () => [
        ['redis_version', '7.0.0'], // the Redis whose behaviour this copies; clients read it
        ['redis_mode', 'standalone'],
        ['process_id', process.pid],
        ['tcp_port', s.port],
        ['uptime_in_seconds', uptime],
        ['uptime_in_days', Math.floor(uptime / 86400)],
      ],
    ],
    ['Clients', () => [['connected_clients', s.connectedClients]]],
    [
      'Memory',
      () => [
        ['used_memory', s.db.usedMemory],
        ['used_memory_human', human(s.db.usedMemory)],
        ['used_memory_rss', rss],
        ['used_memory_rss_human', human(rss)],
        ['maxmemory', s.db.maxmemory],
        ['maxmemory_human', human(s.db.maxmemory)],
        ['maxmemory_policy', s.db.policy],
      ],
    ],
    [
      'Persistence',
      () => [
        ['loading', 0],
        ['aof_enabled', s.aofEnabled ? 1 : 0],
      ],
    ],
    [
      'Stats',
      () => [
        ['total_connections_received', s.connectionsReceived],
        ['total_commands_processed', s.commandsProcessed],
        ['expired_keys', s.db.expiredKeys],
        ['evicted_keys', s.db.evictedKeys],
        ['pubsub_channels', s.pubsub.channels().length],
        ['pubsub_patterns', s.pubsub.numpat()],
      ],
    ],
    ['Replication', () => s.repl.info()],
    [
      'Keyspace',
      () =>
        s.db.size === 0
          ? []
          : [['db0', `keys=${s.db.size},expires=${s.db.volatileKeys},avg_ttl=0`]],
    ],
  ];
  return sections
    .filter(([name]) => every || wanted.includes(name.toLowerCase()))
    .map(
      ([name, fields]) =>
        `# ${name}\r\n${fields()
          .map(([k, v]) => `${k}:${v}\r\n`)
          .join('')}`,
    )
    .join('\r\n');
}

/** Bytes as Redis shows them: 512B, 1.50K, 100.00M. */
export function human(bytes: number): string {
  const units = ['B', 'K', 'M', 'G', 'T'];
  let n = bytes;
  let i = 0;
  for (; n >= 1024 && i < units.length - 1; i++) n /= 1024;
  return i === 0 ? `${n}B` : `${n.toFixed(2)}${units[i]}`;
}
