# 2. Replication protocol and snapshot format

Date: 2026-12-19

## Status

Accepted

## Context

A replica keeps a copy of a primary's data and stays up to date by receiving every write. When
the link between them drops, the replica should catch up on what it missed (a _partial_
resynchronisation) rather than copy the whole dataset again (a _full_ one).

Redis does this with the `PSYNC` protocol:

- Each primary has a 40-character replication ID and an offset: the number of bytes of write
  commands it has sent so far.
- It keeps the most recent bytes in a fixed-size ring buffer, the _backlog_ (1 MB by default).
- A replica sends `PSYNC <id> <offset>`. If the ID matches and the backlog still holds that
  offset, the primary replies `+CONTINUE` and sends only the missing bytes. Otherwise it replies
  `+FULLRESYNC <id> <offset>`, sends a snapshot of all data, then streams new writes.
- The snapshot is an RDB file, Redis' binary dump format, sent as `$<length>\r\n<bytes>`.

## Decision

redis-ts follows the Redis protocol for everything except the snapshot's contents: the
handshake (`PING`, `REPLCONF listening-port`, `REPLCONF capa psync2`, `PSYNC`), replication IDs
and offsets, the backlog, `+FULLRESYNC` and `+CONTINUE`, acknowledgements (`REPLCONF ACK`
every second, `REPLCONF GETACK`), a `PING` from the primary every 10 seconds, and the second
replication ID that lets other replicas continue partially after a replica is promoted.

The snapshot keeps the same framing, `$<length>\r\n<bytes>`, but the bytes are RESP commands
that rebuild the data (`SET`, `RPUSH`, `HSET`, `SADD`, `ZADD` and `PEXPIREAT`), the same form
as the append-only file and the replication stream.

Alternatives considered:

- **Write and read real RDB files.** This would let redis-ts and real Redis replicate from each
  other. Writing RDB is manageable, but reading files from real Redis means supporting its
  compact encodings (listpack, intset, quicklist) and their versions, which is a project of its
  own. Rejected for now; it can be added later without changing the protocol.
- **A custom protocol.** Simpler, but it would teach less, and would make a later move to RDB
  harder. Rejected.

## Consequences

- redis-ts can replicate only from redis-ts. A redis-ts replica pointed at a real Redis sees the
  RDB signature and stops with a clear error instead of loading garbage.
- One code path, RESP commands, serves the append-only file, the replication stream and the
  snapshot.
- Keys expire only on the primary, as in Redis: when a key expires there, a `DEL` goes to its
  replicas and its append-only file. A replica hides expired keys from reads but never deletes
  them itself, so its data cannot drift from the primary's.
- A replica writes what it receives to its own backlog and passes it on, so replicas can have
  replicas of their own (chained replication), and a promoted replica can serve its old
  siblings partially.
