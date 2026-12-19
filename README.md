# redis-ts

A Redis-compatible in-memory data store written from scratch in TypeScript on Node.js. It speaks
the RESP protocol, so standard clients such as `redis-cli` and `ioredis` can talk to it.

> **Status: in progress.** The server speaks RESP and handles `PING`, `ECHO` and the string
> commands `GET`, `SET`, `INCR`, `DEL` and `EXISTS`, plus lists, hashes, sets, sorted sets and key
> expiry (`EXPIRE`, `TTL`, `PERSIST`, ...), with optional append-only file persistence.

## Why

To learn how a real data store works by building one: a streaming protocol parser, core data
structures (including a skip list for sorted sets), key expiry, crash-safe persistence and
replication. It is tested against real Redis to check compatibility.

## Getting started

Requires Node.js 20.19 or newer.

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

Start a real Redis 7 on port 6379 for comparison tests:

```sh
docker compose up -d
```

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
- [ ] Differential tests against real Redis
- [ ] Replication with partial resynchronisation
- [ ] Transactions: `MULTI`, `EXEC`, `DISCARD`, `WATCH`
- [ ] Pub/sub
- [ ] Memory limits and eviction policies
- [ ] `INFO`
- [ ] Benchmarks and profiling against real Redis

## License

[MIT](LICENSE)
