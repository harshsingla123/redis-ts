import crypto from 'node:crypto';
import net from 'node:net';
import {
  OK,
  RespParser,
  array,
  bulk,
  encode,
  error,
  integer,
  simple,
  toArgv,
  type RespValue,
} from '../protocol/resp.js';
import { Backlog } from './backlog.js';

/*
 * Replication with partial resynchronisation, following Redis' PSYNC protocol. See
 * docs/adr/0002 for how it works and how it differs from Redis (the snapshot format).
 */

export const DEFAULT_BACKLOG_SIZE = 1024 * 1024; // 1 MB, Redis' repl-backlog-size
const PING_EVERY_MS = 10_000; // primary to replicas, Redis' repl-ping-replica-period
const ACK_EVERY_MS = 1_000; // replica to primary
const TIMEOUT_MS = 60_000; // a link with no traffic for this long is dead (repl-timeout)
const RETRY_MS = 1_000; // a replica reconnects this often while its link is down
const NO_ID = '0'.repeat(40);

/** Per-connection state the server keeps for each client. */
export interface Connection {
  socket: net.Socket;
  /** The port a replica says it listens on (REPLCONF listening-port), shown by ROLE. */
  listeningPort: number;
  /** Set once the connection has become a replica with PSYNC. */
  replica?: { ackOffset: number };
}

/** What replication needs from the server. */
export interface ReplicationHooks {
  /** Our own listening port, sent to the primary. */
  port(): number;
  /** The whole dataset as commands, for a full resynchronisation. */
  snapshot(): Buffer[][];
  /** Runs commands received from the primary; a full resync empties the keyspace first. */
  apply(commands: Buffer[][], fullSync: boolean): void;
  /** Called when this server becomes a replica or stops being one. */
  roleChanged(replica: boolean): void;
  log(message: string): void;
}

export class Replication {
  replid = newId();
  /** The previous replication ID, valid up to secondReplidOffset, after a promotion. */
  private replid2 = NO_ID;
  private secondReplidOffset = -1;
  readonly backlog: Backlog;
  private readonly replicas = new Set<Connection>();
  /** Our link to a primary, when we are a replica. */
  private link: PrimaryLink | undefined;
  private readonly pingTimer: NodeJS.Timeout;

  constructor(
    readonly hooks: ReplicationHooks,
    backlogSize = DEFAULT_BACKLOG_SIZE,
  ) {
    this.backlog = new Backlog(backlogSize);
    this.pingTimer = setInterval(() => {
      if (this.replicas.size > 0) this.feed([[Buffer.from('PING')]]);
    }, PING_EVERY_MS).unref();
  }

  get isReplica(): boolean {
    return this.link !== undefined;
  }

  /**
   * On a primary: sends write commands to the replicas and the backlog. A replica ignores this; it
   * passes on its primary's stream byte for byte instead.
   */
  feed(commands: Buffer[][]): void {
    if (this.link || commands.length === 0) return;
    this.send(Buffer.concat(commands.map((argv) => encode(array(argv.map((a) => bulk(a)))))));
  }

  /** Adds bytes to the replication stream: the backlog, and every replica. */
  send(data: Buffer): void {
    this.backlog.append(data);
    // shortcut: no limit on what is buffered for a slow replica (Redis drops it past 256 MB); add
    // one if replicas can fall far behind.
    for (const replica of this.replicas) replica.socket.write(data);
  }

  /** Handles REPLICAOF, SLAVEOF, ROLE and REPLCONF; undefined for any other command. */
  command(name: string, argv: Buffer[], conn: Connection): RespValue | undefined {
    switch (name) {
      case 'replicaof':
      case 'slaveof':
        return argv.length === 3 ? this.replicaOf(argv[1]!, argv[2]!) : wrongArity(name);
      case 'role':
        return argv.length === 1 ? this.role() : wrongArity(name);
      case 'replconf':
        return this.replconf(argv, conn);
      default:
        return undefined;
    }
  }

  /**
   * PSYNC <replid> <offset>: returns the bytes to send. On success the connection is a replica from
   * then on, so the server must write these bytes before anything else reaches it.
   */
  psync(argv: Buffer[], conn: Connection): Buffer {
    if (argv.length !== 3) return encode(wrongArity('psync'));
    if (this.link && this.link.state !== 'connected') {
      return encode(error("NOMASTERLINK Can't SYNC while not connected with my master"));
    }
    const id = argv[1]!.toString('latin1');
    const from = Number(argv[2]!.toString('latin1'));
    // Same rule as Redis: the replica must share our history, and the backlog must still hold
    // everything it is missing.
    const sameHistory =
      id === this.replid || (id === this.replid2 && from <= this.secondReplidOffset);
    const missing = sameHistory && Number.isInteger(from) ? this.backlog.since(from) : null;

    let reply: Buffer;
    if (missing) {
      this.hooks.log(`partial resync of a replica: ${missing.length} bytes from offset ${from}`);
      reply = Buffer.concat([Buffer.from(`+CONTINUE ${this.replid}\r\n`), missing]);
    } else {
      const payload = Buffer.concat(
        this.hooks.snapshot().map((cmd) => encode(array(cmd.map((a) => bulk(a))))),
      );
      this.hooks.log(`full resync of a replica: ${payload.length} bytes`);
      reply = Buffer.concat([
        Buffer.from(`+FULLRESYNC ${this.replid} ${this.backlog.offset}\r\n$${payload.length}\r\n`),
        payload,
      ]);
    }

    conn.replica = { ackOffset: 0 };
    this.replicas.add(conn);
    conn.socket.setTimeout(TIMEOUT_MS, () => conn.socket.destroy());
    conn.socket.once('close', () => this.replicas.delete(conn));
    return reply;
  }

  /** Input from a connection that has become a replica: only REPLCONF ACK <offset> matters. */
  fromReplica(conn: Connection, argv: Buffer[]): void {
    const [name, option, value] = argv.map((a) => a.toString('latin1').toLowerCase());
    if (name === 'replconf' && option === 'ack' && conn.replica) {
      conn.replica.ackOffset = Number(value) || 0;
    }
  }

  /** Starts replicating from host:port, keeping our data until the primary says otherwise. */
  follow(host: string, port: number): void {
    this.link?.close();
    this.disconnectReplicas(); // their history is about to change; they will reconnect
    this.link = new PrimaryLink(this, host, port);
    this.hooks.roleChanged(true);
    this.hooks.log(`replicating from ${host}:${port}`);
  }

  /** Stops everything: links, timers and replica connections. */
  stop(): void {
    clearInterval(this.pingTimer);
    this.link?.close();
    this.disconnectReplicas();
  }

  /** PSYNC arguments for our primary: our replication ID and the next byte we need. */
  psyncArgs(): [string, string] {
    return [this.replid, String(this.backlog.offset + 1)];
  }

  /** After a full resync: the primary's data and history replace ours. */
  loadSnapshot(id: string, offset: number, commands: Buffer[][]): void {
    this.disconnectReplicas();
    this.hooks.apply(commands, true);
    this.replid = id;
    this.replid2 = NO_ID;
    this.secondReplidOffset = -1;
    this.backlog.reset(offset);
  }

  /** After +CONTINUE: the primary may have a new ID (it was promoted); our history goes on. */
  continueWith(id: string | undefined): void {
    if (id === undefined || id === this.replid) return;
    this.shiftReplid(id);
    this.disconnectReplicas();
  }

  /** Commands and raw bytes from the primary's stream: applied, kept and passed on. */
  applyStream(commands: Buffer[][], bytes: Buffer): void {
    this.hooks.apply(commands, false);
    this.send(bytes);
  }

  /** The field:value pairs of INFO's Replication section. */
  info(): [string, string | number][] {
    const ids: [string, string | number][] = [
      ['master_replid', this.replid],
      ['master_replid2', this.replid2],
      ['master_repl_offset', this.backlog.offset],
      ['second_repl_offset', this.secondReplidOffset],
      ['repl_backlog_size', this.backlog.size],
    ];
    if (this.link) {
      return [
        ['role', 'slave'],
        ['master_host', this.link.host],
        ['master_port', this.link.port],
        ['master_link_status', this.link.state === 'connected' ? 'up' : 'down'],
        ['slave_repl_offset', this.backlog.offset],
        ...ids,
      ];
    }
    const replicas = [...this.replicas].map((r, i): [string, string] => [
      `slave${i}`,
      `ip=${(r.socket.remoteAddress ?? '?').replace(/^::ffff:/, '')},port=${r.listeningPort},state=online,offset=${r.replica?.ackOffset ?? 0}`,
    ]);
    return [['role', 'master'], ['connected_slaves', replicas.length], ...replicas, ...ids];
  }

  private replicaOf(hostArg: Buffer, portArg: Buffer): RespValue {
    const host = hostArg.toString();
    const portText = portArg.toString();
    if (host.toLowerCase() === 'no' && portText.toLowerCase() === 'one') {
      if (this.link) {
        this.link.close();
        this.link = undefined;
        // A new history starts here, but replicas that followed our old primary up to now can
        // still continue partially with the old ID.
        this.shiftReplid(newId());
        this.disconnectReplicas();
        this.hooks.roleChanged(false);
        this.hooks.log('promoted to primary');
      }
      return OK;
    }
    const port = /^[0-9]+$/.test(portText) ? Number(portText) : NaN;
    if (!(port > 0 && port < 65536)) return error('ERR value is not an integer or out of range');
    if (this.link?.host === host && this.link.port === port) {
      return simple('OK Already connected to specified master');
    }
    this.follow(host, port);
    return OK;
  }

  private role(): RespValue {
    if (this.link) {
      const connected = this.link.state === 'connected';
      return array([
        bulk('slave'),
        bulk(this.link.host),
        integer(this.link.port),
        bulk(this.link.state),
        integer(connected ? this.backlog.offset : -1),
      ]);
    }
    return array([
      bulk('master'),
      integer(this.backlog.offset),
      array(
        [...this.replicas].map((r) =>
          array([
            bulk((r.socket.remoteAddress ?? '?').replace(/^::ffff:/, '')),
            bulk(String(r.listeningPort)),
            bulk(String(r.replica?.ackOffset ?? 0)),
          ]),
        ),
      ),
    ]);
  }

  private replconf(argv: Buffer[], conn: Connection): RespValue {
    if (argv.length % 2 === 0) return error('ERR syntax error');
    for (let i = 1; i < argv.length; i += 2) {
      const option = argv[i]!.toString().toLowerCase();
      const value = argv[i + 1]!.toString();
      if (option === 'listening-port') {
        if (!/^[0-9]+$/.test(value)) return error('ERR value is not an integer or out of range');
        conn.listeningPort = Number(value);
      } else if (!['ip-address', 'capa', 'ack', 'getack'].includes(option)) {
        // capa: we accept any; our snapshots are never RDB or EOF-marked anyway.
        return error(`ERR Unrecognized REPLCONF option: ${option}`);
      }
    }
    return OK;
  }

  private shiftReplid(id: string): void {
    this.replid2 = this.replid;
    this.secondReplidOffset = this.backlog.offset + 1;
    this.replid = id;
  }

  private disconnectReplicas(): void {
    for (const replica of this.replicas) replica.socket.destroy();
    this.replicas.clear();
  }
}

/** The replica's side: connects, handshakes, syncs, applies the stream, reconnects. */
class PrimaryLink {
  state: 'connect' | 'connecting' | 'sync' | 'connected' = 'connect';
  private socket: net.Socket | undefined;
  private retry: NodeJS.Timeout | undefined;
  private ackTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private readonly repl: Replication,
    readonly host: string,
    readonly port: number,
  ) {
    this.connect();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retry);
    clearInterval(this.ackTimer);
    this.socket?.destroy();
  }

  private connect(): void {
    this.state = 'connecting';
    const socket = net.connect(this.port, this.host);
    this.socket = socket;
    socket.setTimeout(TIMEOUT_MS, () => socket.destroy());
    socket.on('error', () => {}); // reported through 'close'
    socket.on('close', () => {
      clearInterval(this.ackTimer);
      if (this.closed) return;
      this.state = 'connect';
      this.retry = setTimeout(() => this.connect(), RETRY_MS).unref();
    });
    this.sync(socket).catch((err: Error) => {
      if (!this.closed && !socket.destroyed) this.repl.hooks.log(`replication: ${err.message}`);
      socket.destroy();
    });
  }

  private async sync(socket: net.Socket): Promise<void> {
    const reader = new LineReader(socket);
    const ask = (...args: string[]) => {
      socket.write(encode(array(args.map((a) => bulk(a)))));
      return reader.line();
    };
    const expect = (reply: string, wanted: string, step: string) => {
      if (reply !== wanted) throw new Error(`${step} failed: ${reply}`);
    };

    expect(await ask('PING'), '+PONG', 'PING');
    expect(
      await ask('REPLCONF', 'listening-port', String(this.repl.hooks.port())),
      '+OK',
      'REPLCONF',
    );
    expect(await ask('REPLCONF', 'capa', 'psync2'), '+OK', 'REPLCONF');
    const reply = await ask('PSYNC', ...this.repl.psyncArgs());

    const full = /^\+FULLRESYNC ([0-9a-f]{40}) ([0-9]+)$/.exec(reply);
    const partial = /^\+CONTINUE(?: ([0-9a-f]{40}))?$/.exec(reply);
    if (full) {
      this.state = 'sync';
      const header = (await reader.line()).replace(/^\n+/, ''); // Redis sends \n while it saves
      const size = /^\$([0-9]+)$/.exec(header);
      if (!size) throw new Error(`bad snapshot header: ${header}`);
      const payload = await reader.bytes(Number(size[1]));
      if (payload.subarray(0, 5).toString() === 'REDIS') {
        throw new Error('the primary sent an RDB file; redis-ts replicates only from redis-ts');
      }
      this.repl.loadSnapshot(full[1]!, Number(full[2]), parseCommands(payload));
    } else if (partial) {
      this.repl.continueWith(partial[1]);
    } else {
      throw new Error(`PSYNC failed: ${reply}`);
    }

    this.state = 'connected';
    this.repl.hooks.log(`${full ? 'full' : 'partial'} resync from ${this.host}:${this.port} done`);
    const ack = () =>
      socket.write(
        encode(array(['REPLCONF', 'ACK', String(this.repl.backlog.offset)].map((a) => bulk(a)))),
      );
    this.ackTimer = setInterval(ack, ACK_EVERY_MS).unref();

    // From here on the primary sends its write stream. Offsets count whole commands only, so a
    // command split across packets counts once it has fully arrived.
    const parser = new RespParser(false);
    let partialBytes: Buffer = Buffer.alloc(0);
    let tx: { commands: Buffer[][]; bytes: Buffer[] } | null = null;
    const onData = (chunk: Buffer) => {
      const data = partialBytes.length > 0 ? Buffer.concat([partialBytes, chunk]) : chunk;
      let frames;
      try {
        frames = parser.feed(chunk);
      } catch (err) {
        this.repl.hooks.log(`replication: bad stream from primary: ${(err as Error).message}`);
        socket.destroy();
        return;
      }
      const used = data.length - parser.pending;
      partialBytes = data.subarray(used);
      if (used === 0) return;
      // A transaction is applied, counted and passed on only once its EXEC arrives, so readers
      // here never see half of one, and a dropped link makes the primary resend it whole.
      const ready: Buffer[][] = [];
      const readyBytes: Buffer[] = [];
      let getack = false;
      let position = 0;
      for (const frame of frames) {
        const size = encode(frame).length;
        const bytes = data.subarray(position, position + size);
        position += size;
        const argv = toArgv(frame) ?? [];
        const name = argv[0]?.toString().toLowerCase();
        if (tx) {
          tx.commands.push(argv);
          tx.bytes.push(bytes);
          if (name === 'exec') {
            ready.push(...tx.commands);
            readyBytes.push(...tx.bytes);
            tx = null;
          }
          continue;
        }
        if (name === 'multi') {
          tx = { commands: [argv], bytes: [bytes] };
          continue;
        }
        if (name === 'replconf') getack ||= argv[1]?.toString().toLowerCase() === 'getack';
        else if (argv.length > 0) ready.push(argv);
        readyBytes.push(bytes);
      }
      if (position !== used) {
        this.repl.hooks.log('replication: the primary sent commands in an unexpected encoding');
        socket.destroy();
        return;
      }
      if (readyBytes.length > 0) this.repl.applyStream(ready, Buffer.concat(readyBytes));
      if (getack) ack();
    };
    reader.handOver(onData);
  }
}

/** Reads the handshake: whole lines and exact byte counts, then hands the socket over. */
class LineReader {
  private buffer: Buffer = Buffer.alloc(0);
  private wake: (() => void) | undefined;
  private ended = false;
  private onData: ((chunk: Buffer) => void) | undefined;

  constructor(socket: net.Socket) {
    socket.on('data', (chunk) => {
      if (this.onData) return this.onData(chunk);
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.notify();
    });
    socket.on('close', () => {
      this.ended = true;
      this.notify();
    });
  }

  async line(): Promise<string> {
    for (;;) {
      const end = this.buffer.indexOf('\r\n');
      if (end !== -1) {
        const line = this.buffer.toString('latin1', 0, end);
        this.buffer = this.buffer.subarray(end + 2);
        return line;
      }
      await this.more();
    }
  }

  async bytes(count: number): Promise<Buffer> {
    while (this.buffer.length < count) await this.more();
    const bytes = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return bytes;
  }

  /** Sends all further data, starting with anything already buffered, to `onData`. */
  handOver(onData: (chunk: Buffer) => void): void {
    this.onData = onData;
    if (this.buffer.length > 0) onData(this.buffer);
    this.buffer = Buffer.alloc(0);
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  private more(): Promise<void> {
    if (this.ended) return Promise.reject(new Error('connection to primary closed'));
    return new Promise((resolve) => (this.wake = resolve));
  }
}

/** A snapshot payload: RESP arrays of bulk strings, nothing else, nothing left over. */
function parseCommands(payload: Buffer): Buffer[][] {
  const parser = new RespParser(false);
  const commands = parser.feed(payload).map((frame) => toArgv(frame));
  if (parser.pending > 0 || commands.some((argv) => argv === null)) {
    throw new Error('the primary sent a damaged snapshot');
  }
  return commands as Buffer[][];
}

function newId(): string {
  return crypto.randomBytes(20).toString('hex');
}

function wrongArity(name: string): RespValue {
  return error(`ERR wrong number of arguments for '${name}' command`);
}
