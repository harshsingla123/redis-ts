import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Client,
  connectReference,
  describe as describeCommand,
  findReference,
  sameReply,
  show,
  startOurs,
  type Arg,
} from './harness.js';

/*
 * Every command below runs on a real Redis and on redis-ts, and the replies must match. Nothing
 * here says what a reply should be: real Redis decides.
 */

const reference = await findReference();
if (reference === null) {
  console.warn('differential tests skipped: no Redis on 127.0.0.1:6379 (docker compose up -d)');
}

let theirs: Client;
beforeAll(async () => {
  if (reference) theirs = await connectReference(reference);
});
afterAll(async () => {
  if (!reference) return;
  await reset();
  theirs.close();
});

/** Empties database 15, first ending any MULTI or WATCH a scenario left open on our connection. */
async function reset(): Promise<void> {
  await theirs.send(['DISCARD']);
  await theirs.send(['UNWATCH']);
  await theirs.send(['FLUSHDB']);
}

/** A command as text split on spaces, or as an argument list for empty or binary arguments. */
type Step = string | Arg[];

/**
 * Runs the steps on both servers from an empty keyspace and returns every mismatch, so one
 * failure shows all the differences in the scenario at once.
 */
async function compare(steps: Step[]): Promise<string[]> {
  await reset();
  const ours = await startOurs();
  // "@2 ..." runs on a second client (to break another client's WATCH); "@sleep ms" waits.
  const theirs2 = await Client.connect(reference!.port, reference!.host);
  await theirs2.send(['SELECT', '15']);
  const ours2 = await Client.connect(ours.port);
  const mismatches: string[] = [];
  let queued: string[] = []; // names of the commands in the open MULTI, to compare EXEC's replies
  try {
    for (const step of steps) {
      let args = typeof step === 'string' ? step.split(' ') : step;
      if (args[0] === '@sleep') {
        await new Promise((resolve) => setTimeout(resolve, Number(args[1])));
        continue;
      }
      const second = args[0] === '@2';
      if (second) args = args.slice(1);
      // "@pushed" compares the messages a connection received without asking.
      const ask = async (client: Client) =>
        args[0] === '@pushed' ? (await client.pushed()).map(show) : show(await client.send(args));
      const want = await ask(second ? theirs2 : theirs);
      const got = await ask(second ? ours2 : ours.client);
      const name = args[0]!.toString().toLowerCase();
      const same =
        name === 'exec' && Array.isArray(want) && Array.isArray(got) && want.length === got.length
          ? want.every((w, i) => sameReply(queued[i] ?? '', got[i]!, w))
          : sameReply(name, got, want);
      if (!same) {
        mismatches.push(
          `${second ? '@2 ' : ''}${describeCommand(args)}\n  redis:    ${JSON.stringify(want)}\n  redis-ts: ${JSON.stringify(got)}`,
        );
      }
      if (!second && want === '+QUEUED') queued.push(name);
      if (!second && ['multi', 'exec', 'discard'].includes(name)) queued = [];
    }
  } finally {
    theirs2.close();
    ours2.close();
    await ours.stop();
  }
  return mismatches;
}

const scenarios: Record<string, Step[]> = {
  'pub/sub': [
    'PUBLISH news nobody-listens',
    '@2 SUBSCRIBE news sport',
    '@2 @pushed',
    'PUBLISH news hello',
    'PUBLISH nobody x',
    ['PUBLISH', 'news', Buffer.from([0, 255, 13, 10])],
    '@2 @pushed',
    '@2 GET a',
    '@2 MULTI',
    '@2 PING',
    '@2 PING hi',
    '@2 PSUBSCRIBE n* s?ort',
    '@2 @pushed',
    'PUBLISH news again',
    'PUBLISH sport x',
    'PUBLISH nope x',
    '@2 @pushed',
    'PUBSUB NUMSUB news sport none',
    'PUBSUB NUMPAT',
    'PUBSUB CHANNELS n*',
    'PUBSUB CHANNELS a b',
    'PUBSUB numpat x',
    'PUBSUB FOO',
    'PUBSUB',
    'SUBSCRIBE',
    '@2 UNSUBSCRIBE news',
    '@2 PUNSUBSCRIBE n* s?ort nothing',
    '@2 @pushed',
    '@2 UNSUBSCRIBE',
    '@2 UNSUBSCRIBE',
    '@2 PUNSUBSCRIBE',
    '@2 GET a',
    'PUBSUB NUMSUB news',
    'PUBSUB NUMPAT',
    '@2 PSUBSCRIBE *',
    'MULTI',
    'PUBLISH a 1',
    'PUBLISH b 2',
    'EXEC',
    ['PUBLISH', '', 'empty channel'],
    '@2 @pushed',
  ],
  transactions: [
    'MULTI',
    'SET a 1',
    'INCR a',
    'LPUSH l x y',
    'GET a',
    'EXEC',
    'GET a',
    'MULTI',
    'SET b 1',
    'DISCARD',
    'GET b',
    'EXEC',
    'DISCARD',
    'MULTI',
    'MULTI',
    'WATCH a',
    'SET c 1',
    'EXEC',
    'GET c',
    'MULTI',
    'EXEC',
    'multi',
    'SMEMBERS nothing',
    'TTL a',
    'exec',
  ],
  'transaction errors': [
    'MULTI',
    'SET a 1',
    'NOSUCHCOMMAND x',
    'GET',
    'EXEC',
    'GET a',
    'MULTI',
    'SET a 1',
    'SET a',
    'EXEC',
    'GET a',
    'SET s str',
    'MULTI',
    'LPUSH s x',
    'INCR s',
    'SET s other',
    'ZADD z 1 m',
    'ZADD z x m',
    'EXEC',
    'GET s',
    'ZRANGE z 0 -1 WITHSCORES',
    'MULTI',
    'EXEC extra',
    'DISCARD extra',
    'EXEC',
    'WATCH',
    'UNWATCH extra',
  ],
  watch: [
    'SET a 1',
    'WATCH a',
    'SET a 2',
    'MULTI',
    'SET b 1',
    'EXEC',
    'GET b',
    'WATCH a',
    'MULTI',
    'SET b 2',
    'EXEC',
    'GET b',
    'WATCH a',
    '@2 SET a 3',
    'MULTI',
    'SET b 3',
    'EXEC',
    'GET b',
    'WATCH a missing',
    '@2 SET missing now',
    'MULTI',
    'SET b 4',
    'EXEC',
    'WATCH a',
    'UNWATCH',
    '@2 SET a 4',
    'MULTI',
    'SET b 5',
    'EXEC',
    'WATCH a',
    '@2 SET a 5',
    'MULTI',
    'DISCARD',
    'MULTI',
    'SET b 6',
    'EXEC',
    'GET b',
    'WATCH b',
    'MULTI',
    'UNWATCH',
    'SET b 7',
    'EXEC',
  ],
  'watch: what counts as a change': [
    'SADD s m',
    'HSET h f v',
    'ZADD z 1 m',
    'RPUSH l x',
    'SET p v',
    'WATCH s',
    '@2 SADD s m',
    'MULTI',
    'PING',
    'EXEC',
    'WATCH s',
    '@2 SREM s nope',
    'MULTI',
    'PING',
    'EXEC',
    'WATCH missing',
    '@2 DEL missing',
    '@2 LPOP missing',
    '@2 HDEL missing f',
    '@2 ZREM missing m',
    'MULTI',
    'PING',
    'EXEC',
    'WATCH z',
    '@2 ZADD z 1 m',
    '@2 ZINCRBY z 0 m',
    'MULTI',
    'PING',
    'EXEC',
    'WATCH p',
    '@2 PERSIST p',
    'MULTI',
    'PING',
    'EXEC',
    'WATCH h',
    '@2 HSET h f v',
    'MULTI',
    'PING',
    'EXEC',
    'WATCH z',
    '@2 ZADD z 2 m',
    'MULTI',
    'PING',
    'EXEC',
    'WATCH l',
    '@2 RPUSH l y',
    'MULTI',
    'PING',
    'EXEC',
    'WATCH l',
    '@2 RPOP l',
    'MULTI',
    'PING',
    'EXEC',
    'WATCH p',
    '@2 EXPIRE p 100',
    'MULTI',
    'PING',
    'EXEC',
    'WATCH p',
    '@2 PERSIST p',
    'MULTI',
    'PING',
    'EXEC',
    'WATCH s',
    '@2 SREM s m',
    'MULTI',
    'PING',
    'EXEC',
    'EXISTS s',
  ],
  'watch and expiry': [
    'SET a 1 PX 50',
    'WATCH a',
    '@sleep 100',
    'MULTI',
    'PING',
    'EXEC',
    'SET b 1 PX 50',
    '@sleep 100',
    'WATCH b',
    'MULTI',
    'PING',
    'EXEC',
    'SET c 1 PX 50',
    '@sleep 100',
    'WATCH c',
    'GET c',
    'MULTI',
    'PING',
    'EXEC',
  ],
  connection: [
    'PING',
    'PING hello',
    'ECHO hi',
    ['ECHO', ''],
    'PING a b',
    'ECHO',
    'NOSUCHCOMMAND',
    'NOSUCHCOMMAND with some args',
    'get', // names are case-insensitive, errors use the lower-case name
    'INFO nosuchsection', // other INFO output describes each server, so it cannot match
  ],
  strings: [
    'GET missing',
    'SET k v',
    'GET k',
    ['SET', 'empty', ''],
    'GET empty',
    ['SET', 'bin', Buffer.from([0, 255, 13, 10, 128])],
    'GET bin',
    'SET k v2 NX',
    'SET k v3 XX',
    'SET other v XX',
    'SET k v NX XX',
    'SET k v EX',
    'SET k v EX 0',
    'SET k v EX -5',
    'SET k v EX abc',
    'SET k v PX 100000 EX 100',
    'SET k v ex 100 nx',
    'SET k v FOO',
    'SET k',
    'EXISTS k k missing',
    'DEL k missing k',
    'EXISTS k',
    'DBSIZE',
  ],
  incr: [
    'INCR n',
    'INCR n',
    'SET n 9223372036854775806',
    'INCR n',
    'INCR n',
    'SET n -9223372036854775808',
    'INCR n',
    'SET n 007',
    'INCR n',
    'SET n -0',
    'INCR n',
    'SET n +5',
    'INCR n',
    'SET n 1.5',
    'INCR n',
    ['SET', 'n', ' 5'],
    'INCR n',
    'SET n 99999999999999999999',
    'INCR n',
    'RPUSH l a',
    'INCR l',
    'INCR',
  ],
  expiry: [
    'SET k v EX 100',
    'TTL k',
    'PTTL k',
    'SET k v',
    'TTL k',
    'TTL missing',
    'PTTL missing',
    'EXPIRE k 200',
    'TTL k',
    'PERSIST k',
    'PERSIST k',
    'TTL k',
    'EXPIRE missing 10',
    'EXPIRE k abc',
    'EXPIRE k 9223372036854775807',
    'PEXPIRE k 9223372036854775807',
    'EXPIREAT k 9999999999',
    'TTL k',
    'PEXPIREAT k 99999999999999',
    'EXPIRE k 0',
    'EXISTS k',
    'SET k v',
    'PEXPIRE k -5',
    'EXISTS k',
    'SET k v',
    'EXPIREAT k 1',
    'GET k',
    'RPUSH l a',
    'EXPIRE l 100',
    'RPUSH l b',
    'TTL l',
    'SET s v PX 50000',
    'SET s v2 XX',
    'TTL s',
    'INCR i',
    'EXPIRE i 100',
    'INCR i',
    'TTL i',
    'DBSIZE',
    'EXPIRE k',
    'TTL',
  ],
  lists: [
    'LPUSH l a b c',
    'RPUSH l d e',
    'LRANGE l 0 -1',
    'LRANGE l -2 -1',
    'LRANGE l -100 1',
    'LRANGE l 0 -10',
    'LRANGE l 3 1',
    'LRANGE l 0 100',
    'LRANGE l a 1',
    'LLEN l',
    'LLEN missing',
    'LRANGE missing 0 -1',
    'LPOP l',
    'RPOP l',
    'LPOP l 2',
    'LPOP l 0',
    'RPOP l 10',
    'EXISTS l',
    'LPOP l',
    'LPOP l 2',
    'RPUSH l x',
    'LPOP l -1',
    'LPOP l abc',
    'LPOP l 1 2',
    'LPUSH l',
    'SET s v',
    'LPUSH s a',
    'LRANGE s 0 -1',
    'LLEN s',
  ],
  hashes: [
    'HSET h a 1 b 2',
    'HSET h a 10 c 3',
    'HGET h a',
    'HGET h missing',
    'HGET missing a',
    'HGETALL h',
    'HGETALL missing',
    'HLEN h',
    'HEXISTS h a',
    'HEXISTS h z',
    'HDEL h a z',
    'HDEL h b c',
    'EXISTS h',
    'HSET h a 1 b',
    'HSET h',
    'HDEL h',
    'SET s v',
    'HSET s a 1',
    'HGET s a',
    'HGETALL s',
  ],
  sets: [
    'SADD s a b c a',
    'SADD s c d',
    'SMEMBERS s',
    'SCARD s',
    'SISMEMBER s a',
    'SISMEMBER s z',
    'SREM s a z',
    'SREM s b c d',
    'EXISTS s',
    'SMEMBERS missing',
    'SCARD missing',
    'SADD n 3 1 2 10',
    'SMEMBERS n',
    'SADD s',
    'SET str v',
    'SADD str a',
    'SMEMBERS str',
  ],
  'sorted sets': [
    'ZADD z 1 a 2 b 3 c',
    'ZADD z 5 a 0 d',
    'ZRANGE z 0 -1',
    'ZRANGE z 0 -1 WITHSCORES',
    'ZRANGE z 0 -1 withscores',
    'ZRANGE z 1 2',
    'ZRANGE z -2 -1',
    'ZRANGE z 0 -1 LIMIT',
    'ZRANGE z a 1',
    'ZSCORE z a',
    'ZSCORE z missing',
    'ZCARD z',
    'ZRANK z a',
    'ZRANK z d',
    'ZRANK z missing',
    'ZADD tie 1 y 1 x 0 z 1 w',
    'ZRANGE tie 0 -1',
    'ZRANGEBYSCORE z 1 3',
    'ZRANGEBYSCORE z (1 3',
    'ZRANGEBYSCORE z (2 (5',
    'ZRANGEBYSCORE z -inf +inf WITHSCORES',
    'ZRANGEBYSCORE z 3 1',
    'ZRANGEBYSCORE z abc 1',
    'ZRANGEBYSCORE z ( 1',
    'ZINCRBY z 2.5 a',
    'ZINCRBY z 1 new',
    'ZINCRBY z abc a',
    'ZADD f 1.5 a -2.25 b .5 c 2e3 d 1e400 e',
    'ZADD f 1.5 a -2.25 b .5 c 2e3 d',
    'ZADD f nan e',
    'ZADD f inf e -inf g +inf h',
    'ZRANGE f 0 -1 WITHSCORES',
    'ZINCRBY f -inf e',
    'ZSCORE f e',
    'ZADD p 0.1 a',
    'ZINCRBY p 0.2 a',
    'ZADD p 1e21 big 1e-7 small 123456789012345680000 huge 0.000001 tiny -0 negzero',
    'ZRANGE p 0 -1 WITHSCORES',
    'ZADD z 1',
    'ZADD z 1 a 2',
    'ZADD z',
    'ZREM z a b missing',
    'ZREM z c d new',
    'EXISTS z',
    'SET s v',
    'ZADD s 1 a',
    'ZSCORE s a',
    'ZRANGE s 0 -1',
  ],
  // Redis reads scores with C's strtod, which accepts more spellings than it seems.
  'number formats': [
    ...[
      '0x10',
      '0X1p4',
      ' 1',
      '1 ',
      '',
      'infinity',
      '-Infinity',
      'INF',
      '1e',
      '.',
      '-.5',
      '5.',
      '+.5',
      '1_0',
      '0b1',
      '1e-400',
      '-0.0',
      '1e308',
      '1.7976931348623157e309',
    ].flatMap((s, i): Step[] => [
      ['ZADD', 'z', s, `m${i}`],
      ['ZSCORE', 'z', `m${i}`],
    ]),
    ...[
      '',
      '(',
      '( 1',
      ' 1',
      '1e400',
      '(1e400',
      '-1e400',
      '0x10',
      '(inf',
      'nan',
      '(nan',
      'infinity',
      '1 ',
    ].flatMap((s): Step[] => [
      ['ZRANGEBYSCORE', 'z', s, '+inf'],
      ['ZRANGEBYSCORE', 'z', '-inf', s],
    ]),
    ['ZINCRBY', 'z', '0x10', 'm0'],
    ['ZINCRBY', 'z', ' 1', 'm0'],
    ['ZINCRBY', 'z', '1e308', 'big'],
    ['ZINCRBY', 'z', '1e308', 'big'],
  ],
  'wrong types': [
    'SET str v',
    'RPUSH list a',
    'HSET hash f v',
    'SADD set m',
    'ZADD zset 1 m',
    'GET list',
    'INCR hash',
    'LLEN set',
    'HGET zset f',
    'SCARD str',
    'ZCARD list',
    'LRANGE hash 0 -1',
    'HGETALL set',
    'SISMEMBER zset m',
    'ZRANGE str 0 -1',
    'EXISTS str list hash set zset',
    'SET list v',
    'GET list',
    'DEL str hash set zset',
    'DBSIZE',
  ],
};

describe.skipIf(reference === null)('differential: redis-ts against real Redis', () => {
  for (const [name, steps] of Object.entries(scenarios)) {
    it(name, { timeout: 30_000 }, async () => {
      expect(await compare(steps)).toEqual([]);
    });
  }
});

/* ---------------------------------------------------------------------------------------------
 * Fuzzing: random command sequences over a few keys, so types collide and edge cases come up that
 * nobody thought to write down. Seeded, so a failure can be replayed with FUZZ_SEED.
 */

/** mulberry32: a small, fast, seeded random number generator. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generator(seed: number) {
  const rand = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const some = <T>(make: () => T, max = 3): T[] =>
    Array.from({ length: 1 + Math.floor(rand() * max) }, make);

  const key = () => pick(['a', 'b', 'c', 'd']);
  const member = () => pick(['x', 'y', 'z', 'w', '1', '2', '10', '']);
  const value = () => pick(['v', '0', '1', '-1', '42', '007', '-0', '1.5', '', 'hello world']);
  const index = () => String(Math.floor(rand() * 11) - 5);
  const count = () => pick(['0', '1', '2', '5', '-1', 'x']);
  const score = () =>
    pick(['0', '1', '-1', '2.5', '.5', '0.1', '1e3', '-2e-3', 'inf', '-inf', '3']);
  const bound = () => pick(['-inf', '+inf', '0', '1', '(1', '2.5', '(2.5', '-1', 'x']);
  const seconds = () => pick(['100', '5000', '0', '-1', 'x']);
  const at = () => pick([String(Math.floor(Date.now() / 1000) + 1000), '1', '0']);

  const commands: (() => string[])[] = [
    () => ['SET', key(), value()],
    () => [
      'SET',
      key(),
      value(),
      ...pick([[], ['NX'], ['XX'], ['EX', seconds()], ['PX', '900000']]),
    ],
    () => ['GET', key()],
    () => ['INCR', key()],
    () => ['DEL', ...some(key)],
    () => ['EXISTS', ...some(key)],
    () => ['DBSIZE'],
    () => [pick(['EXPIRE', 'PEXPIRE']), key(), seconds()],
    () => [pick(['EXPIREAT', 'PEXPIREAT']), key(), at()],
    () => [pick(['TTL', 'PERSIST']), key()],
    () => [pick(['LPUSH', 'RPUSH']), key(), ...some(member)],
    () => [pick(['LPOP', 'RPOP']), key(), ...(rand() < 0.5 ? [] : [count()])],
    () => ['LLEN', key()],
    () => ['LRANGE', key(), index(), index()],
    () => ['HSET', key(), ...some(() => [member(), value()]).flat()],
    () => ['HGET', key(), member()],
    () => ['HDEL', key(), ...some(member)],
    () => [pick(['HGETALL', 'HLEN']), key()],
    () => ['HEXISTS', key(), member()],
    () => [pick(['SADD', 'SREM']), key(), ...some(member)],
    () => [pick(['SMEMBERS', 'SCARD']), key()],
    () => ['SISMEMBER', key(), member()],
    () => ['ZADD', key(), ...some(() => [score(), member()]).flat()],
    () => ['ZINCRBY', key(), score(), member()],
    () => ['ZREM', key(), ...some(member)],
    () => [pick(['ZSCORE', 'ZRANK']), key(), member()],
    () => ['ZCARD', key()],
    () => ['ZRANGE', key(), index(), index(), ...(rand() < 0.5 ? [] : ['WITHSCORES'])],
    () => ['ZRANGEBYSCORE', key(), bound(), bound(), ...(rand() < 0.5 ? [] : ['WITHSCORES'])],
    () => [pick(['MULTI', 'EXEC', 'DISCARD', 'UNWATCH'])],
    () => ['WATCH', ...some(key)],
    () => ['@2', 'SET', key(), value()],
  ];
  return () => pick(commands)();
}

describe.skipIf(reference === null)('differential: random command sequences', () => {
  // FUZZ_SEED=n replays one seed; FUZZ_RUNS=n tries seeds 1 to n (8 by default).
  const fixed = process.env.FUZZ_SEED;
  const runs = Number(process.env.FUZZ_RUNS ?? 8);
  const seeds =
    fixed === undefined ? Array.from({ length: runs }, (_, i) => i + 1) : [Number(fixed)];
  for (const seed of seeds) {
    it(`seed ${seed}`, { timeout: 30_000 }, async () => {
      const next = generator(seed);
      const steps = Array.from({ length: 500 }, next);
      const mismatches = await compare(steps);
      // Later mismatches usually follow from the first one, so show only that.
      expect(mismatches.slice(0, 1), `FUZZ_SEED=${seed}`).toEqual([]);
    });
  }
});

/* Pattern matching, which has many edge cases, checked through PUBLISH's count of receivers. */
describe.skipIf(reference === null)('differential: pub/sub patterns', () => {
  for (const seed of [1, 2, 3]) {
    it(`seed ${seed}`, { timeout: 30_000 }, async () => {
      const rand = random(seed);
      const text = (chars: string, max: number) =>
        Array.from({ length: Math.floor(rand() * (max + 1)) }, () =>
          chars.charAt(Math.floor(rand() * chars.length)),
        ).join('');
      const steps: Step[] = [];
      for (let i = 0; i < 80; i++) {
        const pattern = text('ab*?[]^-\\', 5);
        steps.push(['@2', 'PSUBSCRIBE', pattern]);
        for (let j = 0; j < 4; j++) steps.push(['PUBLISH', text('ab-]\\', 3), 'x']);
        steps.push('@2 @pushed', ['@2', 'PUNSUBSCRIBE', pattern]);
      }
      expect((await compare(steps)).slice(0, 1)).toEqual([]);
    });
  }
});
