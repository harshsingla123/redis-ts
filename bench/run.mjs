// Benchmarks redis-ts against real Redis with redis-benchmark, then shows where redis-ts spent
// its CPU time. Needs Docker and a build: `docker compose up -d && npm run build && npm run bench`.
//
// redis-benchmark runs in its own container and reaches both servers the same way (through
// host.docker.internal), so neither gets a shorter network path.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PORT = 6390;
const TESTS = 'ping,set,get,incr,lpush,rpush,lpop,rpop,sadd,hset,zadd,lrange_100';
const REQUESTS = '50000';
const CLIENTS = '50';
const profileDir = path.resolve('bench/profiles');

fs.rmSync(profileDir, { recursive: true, force: true });
const server = spawn(
  process.execPath,
  [`--cpu-prof`, `--cpu-prof-dir=${profileDir}`, 'bench/serve.mjs', String(PORT)],
  { stdio: ['pipe', 'inherit', 'inherit'] },
);
await new Promise((resolve) => setTimeout(resolve, 1000));

/** redis-benchmark's CSV for one server: test name to requests/s and latency percentiles. */
function benchmark(port, pipeline) {
  const run = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '--add-host=host.docker.internal:host-gateway',
      'redis:7-alpine',
      'redis-benchmark',
      '-h',
      'host.docker.internal',
      '-p',
      String(port),
      '-t',
      TESTS,
      '-n',
      REQUESTS,
      '-c',
      CLIENTS,
      '-P',
      String(pipeline),
      '--csv',
    ],
    { encoding: 'utf8' },
  );
  if (run.status !== 0) throw new Error(`redis-benchmark failed: ${run.stderr}`);
  const rows = run.stdout
    .trim()
    .split('\n')
    .slice(1)
    .map((line) => JSON.parse(`[${line}]`));
  return new Map(rows.map(([test, rps, , , p50, , p99]) => [test, { rps: +rps, p50, p99 }]));
}

try {
  for (const pipeline of [1, 16]) {
    const redis = benchmark(6379, pipeline);
    const ours = benchmark(PORT, pipeline);
    console.log(`\n### ${CLIENTS} clients, pipeline ${pipeline}, ${REQUESTS} requests per test\n`);
    console.log(
      '| Test | Redis ops/s | redis-ts ops/s | redis-ts / Redis | p50 ms (Redis / ts) | p99 ms (Redis / ts) |',
    );
    console.log('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const [test, r] of redis) {
      const o = ours.get(test);
      if (!o) continue;
      const ratio = `${Math.round((o.rps / r.rps) * 100)}%`;
      console.log(
        `| ${test} | ${r.rps.toFixed(0)} | ${o.rps.toFixed(0)} | ${ratio} | ${r.p50} / ${o.p50} | ${r.p99} / ${o.p99} |`,
      );
    }
  }
} finally {
  server.stdin.end(); // serve.mjs exits, and Node writes the CPU profile
  await new Promise((resolve) => server.on('exit', resolve));
}

// Self time per function, from the samples in the profile.
const file = fs.readdirSync(profileDir).find((f) => f.endsWith('.cpuprofile'));
const profile = JSON.parse(fs.readFileSync(path.join(profileDir, file), 'utf8'));
const hits = new Map();
let total = 0;
for (const node of profile.nodes) {
  const { functionName, url, lineNumber } = node.callFrame;
  if (functionName === '(idle)') continue;
  const where = url ? `${path.basename(url)}:${lineNumber + 1}` : '';
  const name = `${functionName || '(anonymous)'} ${where}`.trim();
  hits.set(name, (hits.get(name) ?? 0) + node.hitCount);
  total += node.hitCount;
}
console.log('\n### Where redis-ts spent its CPU time (busy samples, self time)\n');
console.log('| Function | Share |');
console.log('| --- | ---: |');
for (const [name, count] of [...hits].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
  console.log(`| \`${name}\` | ${((count / total) * 100).toFixed(1)}% |`);
}
