# redis-ts

A Redis-compatible in-memory data store written from scratch in TypeScript on Node.js. It speaks
the RESP protocol, so standard clients such as `redis-cli` and `ioredis` can talk to it.

> **Status: in progress.** The server speaks RESP and handles `PING`, `ECHO` and the string
> commands `GET`, `SET`, `INCR`, `DEL` and `EXISTS`, plus lists, hashes, sets, sorted sets and key
> expiry (`EXPIRE`, `TTL`, `PERSIST`, ...), with optional append-only file persistence and
> replication (`REPLICAOF`, `ROLE`) with partial resynchronisation, transactions (`MULTI`,
> `EXEC`, `DISCARD`, `WATCH`) and pub/sub (`SUBSCRIBE`, `PSUBSCRIBE`, `PUBLISH`). Every command is checked
> against a real Redis 7 by differential tests.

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
`PUBLISH` is not passed on to replicas yet, so a replica's subscribers hear only what is published
on the replica itself.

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
    keyspace.ts              key/value storage, expiry, WATCH tracking
  datatypes/
    skiplist.ts              sorted-set ordering and rank lookup
  persistence/
    aof.ts                   append-only file writing and replay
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
- [ ] Memory limits and eviction policies
- [ ] `INFO`
- [ ] Benchmarks and profiling against real Redis

## License

[MIT](LICENSE)
