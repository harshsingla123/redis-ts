# redis-ts

A Redis-compatible in-memory data store written from scratch in TypeScript on Node.js. It speaks
the RESP protocol, so standard clients such as `redis-cli` and `ioredis` can talk to it.

> **Status: in progress.** The server speaks RESP and handles `PING`, `ECHO` and the string
> commands `GET`, `SET`, `INCR`, `DEL` and `EXISTS`, plus lists, hashes, sets, sorted sets and key
> expiry (`EXPIRE`, `TTL`, `PERSIST`, ...), with optional append-only file persistence and
> replication (`REPLICAOF`, `ROLE`) with partial resynchronisation, transactions (`MULTI`,
> `EXEC`, `DISCARD`, `WATCH`), pub/sub (`SUBSCRIBE`, `PSUBSCRIBE`, `PUBLISH`) and a memory limit
> with eviction policies, and `INFO`. Every command is checked against a real Redis 7 by differential tests.

## Why

To learn how a real data store works by building one: a streaming protocol parser, core data
structures (including a skip list for sorted sets), key expiry, crash-safe persistence and
replication. It is tested against real Redis to check compatibility.

## Getting started

Requires Node.js 22.12 or newer.

```sh
npm install
npm run dev          # start the server on port 6380, restarting on file changes
```

In another terminal:

```sh
redis-cli -p 6380 PING
```

Persistence is off by default, as in Redis. To log every write to `appendonly.aof` and replay it
on startup:

```sh
APPENDONLY=yes npm run dev                      # flush to disk once a second
APPENDONLY=yes APPENDFSYNC=always npm run dev   # flush after every write (or: no)
```

`AOF_PATH` sets another file and `PORT` another port.

### Replication

Start a second server as a replica of the first; it copies the data, then receives every write.
Replicas are read-only, and a replica that loses its link catches up with only what it missed,
if the primary's 1 MB backlog still holds it:

```sh
PORT=6381 REPLICAOF="127.0.0.1 6380" npm run dev
```

`REPLICAOF host port` and `REPLICAOF NO ONE` change this at run time, and `ROLE` shows the state.
redis-ts replicates only from redis-ts: it sends its snapshot as commands rather than an RDB file
([ADR 2](docs/adr/0002-replication-protocol-and-snapshot-format.md)).

### Transactions

`MULTI` queues commands and `EXEC` runs them together; `WATCH` makes `EXEC` fail (a null
reply) if a watched key changes first, as in Redis 7, including a key that expires. A transaction
reaches the AOF and replicas whole, wrapped in `MULTI`/`EXEC`: a crash in the middle of writing
one drops it at restart, and a replica applies it only once its `EXEC` has arrived.

### Pub/sub

`SUBSCRIBE`/`UNSUBSCRIBE`, `PSUBSCRIBE`/`PUNSUBSCRIBE` with Redis' glob patterns, `PUBLISH`, and
`PUBSUB CHANNELS|NUMSUB|NUMPAT`. Messages are not stored: they go to whoever is subscribed at that
moment. A subscribed client may only (un)subscribe and `PING`, as with Redis over RESP2.
As in Redis, `PUBLISH` is passed on to replicas, so their subscribers hear what is published on the
primary, but it is not written to the AOF.

### Memory limits

As in Redis, there is no limit by default. `MAXMEMORY` sets one, and `MAXMEMORY_POLICY` says what
happens when the data grows past it:

```sh
MAXMEMORY=100mb MAXMEMORY_POLICY=allkeys-lru npm run dev
```

Before each command, keys are evicted until the data fits: the least recently used
(`allkeys-lru`, or `volatile-lru` for keys with a TTL only), a random one (`allkeys-random`,
`volatile-random`) or the one that expires soonest (`volatile-ttl`). With `noeviction`, the
default, or when no key may be evicted, commands that add data (`SET`, `LPUSH`, `HSET`, ...) get
Redis' `OOM` error, while reads and deletes still work. Evicted keys reach the AOF and replicas as
`DEL`; replicas never evict on their own. The LFU policies are not supported.

Memory is an estimate of the data's size, not the process's: Node.js cannot tell how many bytes
one key takes, and its heap only shrinks when the garbage collector runs. Each key counts its
bytes plus a fixed overhead, and a large collection is measured from a sample of its elements.

### Password

`REQUIREPASS=<password>` makes clients send `AUTH <password>` (or `AUTH default <password>`) before
any other command. The password and all data travel unencrypted, so put TLS in front of a server that
is reachable from the internet. A replica cannot log in to a primary that has a password.

### INFO

`INFO [section ...]` reports the server's state in Redis' format: the Server, Clients, Memory,
Persistence, Stats, Replication and Keyspace sections, with the fields that apply to redis-ts
(`used_memory`, `evicted_keys`, `expired_keys`, `connected_slaves`, `db0:keys=...` and so on).
`used_memory` is the data's estimated size, the number `maxmemory` is checked against;
`used_memory_rss` is the whole process.

### Benchmarks

`npm run bench` (after `docker compose up -d` and `npm run build`) runs `redis-benchmark` against
real Redis and redis-ts, 50 clients and 50,000 requests per command, without and with pipelining. It
then prints where redis-ts spent its CPU time, from a `--cpu-prof` profile. One run on a Windows
laptop, with Docker Desktop, pipelining 16 commands, so the network matters less:

| Command            | Redis ops/s | redis-ts ops/s | redis-ts / Redis |
| ------------------ | ----------: | -------------: | ---------------: |
| GET                |      67,114 |         38,760 |              58% |
| SET                |      82,237 |         18,546 |              23% |
| SADD / HSET / ZADD |      47–50k |         31–36k |           61–76% |
| LPUSH / RPUSH      |      41–67k |            34k |           51–84% |
| LPOP / RPOP        |      30–32k |         37–38k |         118–126% |

Numbers move by up to 2x between runs on this laptop, so read them as rough sizes. Without
pipelining, Docker's network dominates and both servers run at a few thousand ops/s.

The profile led to one fix: lists were JavaScript arrays, so `LPUSH` and `LPOP` moved every element
of the list on each call and ran at 1–8% of Redis' speed on a 100,000-item list. Lists are now a
ring-buffer deque (`src/datatypes/deque.ts`), where both ends take constant time. Most CPU time now
goes to writing replies to the socket (`writeBuffer`, about 37%).

### Differential tests

The tests in `test/diff` send the same commands to redis-ts and to a real Redis, and fail if any
reply differs, so real Redis is the specification. Start Redis 7 on port 6379, then run the tests:

```sh
docker compose up -d
npm test
```

They use database 15 and refuse to run if it already holds keys. Without a Redis on port 6379
they are skipped; with `REDIS_URL` set (as in CI) a missing Redis is an error. Besides fixed
scenarios they send random command sequences: `FUZZ_RUNS=300` tries more seeds, and a failure
prints the seed to replay with `FUZZ_SEED=<n>`.

## Scripts

| Script              | What it does                                  |
| ------------------- | --------------------------------------------- |
| `npm run dev`       | Run the server with `tsx`, watching for edits |
| `npm run build`     | Compile TypeScript to `dist/`                 |
| `npm start`         | Run the compiled server                       |
| `npm run lint`      | ESLint                                        |
| `npm run typecheck` | TypeScript in strict mode, no output          |
| `npm test`          | Vitest                                        |
| `npm run format`    | Prettier                                      |

## Project layout

```
src/                         server implementation
  server.ts                  TCP listener, connections, transactions, command routing
  protocol/
    resp.ts                  RESP parser, encoder, and reply helpers
  commands/
    index.ts                 command table, validation, and handlers
  store/
    keyspace.ts              key/value storage, expiry, WATCH tracking, eviction
    memory.ts                size estimates and eviction policies for maxmemory
  datatypes/
    skiplist.ts              sorted-set ordering and rank lookup
    deque.ts                 lists: constant-time push and pop at both ends
  persistence/
    aof.ts                   append-only file writing and replay
  info.ts                    INFO sections and fields
  replication/
    replication.ts           primary/replica handshake and streaming
    backlog.ts               recent bytes for partial resynchronisation
    snapshot.ts              snapshot encoding for full resynchronisation
test/                        automated checks
  unit/                      isolated module behavior
    commands.test.ts         command replies and data type behavior
    keyspace.test.ts          storage, expiry, and watched keys
    skiplist.test.ts          sorted-set data structure
    resp.test.ts              protocol parsing and encoding
    aof.test.ts               append-only file replay and recovery
    replication.test.ts       replication data and backlog behavior
    memory.test.ts            memory accounting and eviction policies
  integration/                server behavior over TCP and process restarts
  diff/                       command-by-command comparison with Redis
    harness.ts                starts clients and normalizes responses
    differential.test.ts      fixed and randomized compatibility scenarios
bench/                        benchmarks against real Redis
docs/
  code-guide.html             explanation of the source and request flow
  adr/                        architecture decision records
    0001-record-architecture-decisions.md
    0002-replication-protocol-and-snapshot-format.md

package.json                  scripts and dependencies
tsconfig*.json                TypeScript compiler settings
vitest.config.ts              test runner settings
eslint.config.js              lint rules
docker-compose.yml            local Redis service for differential tests
```

For an explanation of the code and how its parts work together, see [the code guide](docs/code-guide.html).

## Planned features

- [x] RESP2 parser and encoder that handle partial and pipelined input
- [x] Strings: `GET`, `SET` (with `EX`/`PX`/`NX`/`XX`), `INCR`, `DEL`, `EXISTS`
- [x] Lists, hashes and sets
- [x] Sorted sets backed by a skip list
- [x] Key expiry (lazy and active)
- [x] Append-only file persistence, with crash-recovery tests
- [x] Differential tests against real Redis
- [x] Replication with partial resynchronisation
- [x] Transactions: `MULTI`, `EXEC`, `DISCARD`, `WATCH`, `UNWATCH`
- [x] Pub/sub
- [x] Memory limits and eviction policies
- [x] `INFO`
- [x] Benchmarks and profiling against real Redis

## License

[MIT](LICENSE)
