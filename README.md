# redis-ts

A Redis-compatible in-memory data store written from scratch in TypeScript on Node.js. It speaks
the RESP protocol, so standard clients such as `redis-cli` and `ioredis` can talk to it.

> **Status: in progress.** The server speaks RESP and handles `PING`, `ECHO` and the string
> commands `GET`, `SET`, `INCR`, `DEL` and `EXISTS`, plus lists, hashes, sets, sorted sets and key
> expiry (`EXPIRE`, `TTL`, `PERSIST`, ...), with optional append-only file persistence and
> replication (`REPLICAOF`, `ROLE`) with partial resynchronisation. Every command is checked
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
src/
  server.ts            TCP server and connections
  protocol/resp.ts     streaming RESP parser and encoder
  commands/            command table and handlers
  store/keyspace.ts    keyspace and expiry
  datatypes/           data structures (skip list for sorted sets)
  persistence/aof.ts   append-only file
  replication/         primary/replica replication
test/
  unit/                unit tests
  integration/         tests over a real TCP connection
  diff/                differential tests against real Redis
bench/                 benchmarks against real Redis
docs/adr/              architecture decision records
```

## Planned features

- [x] RESP2 parser and encoder that handle partial and pipelined input
- [x] Strings: `GET`, `SET` (with `EX`/`PX`/`NX`/`XX`), `INCR`, `DEL`, `EXISTS`
- [x] Lists, hashes and sets
- [x] Sorted sets backed by a skip list
- [x] Key expiry (lazy and active)
- [x] Append-only file persistence, with crash-recovery tests
- [x] Differential tests against real Redis
- [x] Replication with partial resynchronisation
- [ ] Transactions: `MULTI`, `EXEC`, `DISCARD`, `WATCH`
- [ ] Pub/sub
- [ ] Memory limits and eviction policies
- [ ] `INFO`
- [ ] Benchmarks and profiling against real Redis

## License

[MIT](LICENSE)
