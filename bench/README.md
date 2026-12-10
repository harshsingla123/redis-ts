# Benchmarks

Benchmarks will go here once the server handles real commands.

The plan:

- Compare this server against real Redis 7 (started with `docker compose up -d`) using
  `redis-benchmark`, for example:
  ```sh
  redis-benchmark -p 6380 -t ping,set,get,lpush,zadd -n 100000 -q   # this server
  redis-benchmark -p 6379 -t ping,set,get,lpush,zadd -n 100000 -q   # real Redis
  ```
- Measure throughput with and without pipelining (`-P 16`), and with the AOF on and off.
- Record the machine, Node.js version and exact commands with every result, so runs can be
  reproduced.
- Profile hot paths (RESP parsing, command dispatch) with `node --cpu-prof` and note what changed.
