import fs from 'node:fs';
import { RespParser, array, bulk, encode, toArgv } from '../protocol/resp.js';

/** How often the AOF is flushed to disk, mirroring Redis' appendfsync option. */
export type FsyncPolicy = 'always' | 'everysec' | 'no';

export const FSYNC_POLICIES: readonly FsyncPolicy[] = ['always', 'everysec', 'no'];

/**
 * Append-only file: logs every write command, as RESP, so the keyspace can be rebuilt after a
 * restart or a crash by running the commands again.
 *
 * Writes are synchronous and happen before the client gets its reply, so an acknowledged write is
 * always in the file (in the OS cache at least). The fsync policy decides when the OS cache is
 * forced to disk, which is what survives a power cut:
 *   always   - after every batch of writes: safest, slowest
 *   everysec - once a second (Redis' default): lose at most about a second
 *   no       - leave it to the OS
 * If writing fails (for example a full disk) the error is thrown and the server stops, rather than
 * acknowledge writes it could not log.
 */
export class AppendOnlyFile {
  private readonly fd: number;
  private readonly timer: NodeJS.Timeout | undefined;

  constructor(
    readonly path: string,
    readonly fsync: FsyncPolicy = 'everysec',
  ) {
    this.fd = fs.openSync(path, 'a');
    if (fsync === 'everysec') {
      this.timer = setInterval(() => fs.fsync(this.fd, () => {}), 1000).unref();
    }
  }

  /** Appends commands (each an argv) in one write. */
  append(commands: Buffer[][]): void {
    if (commands.length === 0) return;
    const data = Buffer.concat(commands.map((argv) => encode(array(argv.map((a) => bulk(a))))));
    for (let offset = 0; offset < data.length;) {
      offset += fs.writeSync(this.fd, data, offset);
    }
    if (this.fsync === 'always') fs.fsyncSync(this.fd);
  }

  /** Empties the file, as a replica does before logging a full copy from its primary. */
  truncate(): void {
    // By path: Windows refuses to truncate through a handle opened for appending (EPERM). Ours
    // appends, so its next write lands at the new end.
    fs.truncateSync(this.path, 0);
  }

  close(): void {
    clearInterval(this.timer);
    fs.fsyncSync(this.fd);
    fs.closeSync(this.fd);
  }
}

/** Thrown when the AOF is damaged anywhere but its last command; the server must not start. */
export class AofCorruptError extends Error {
  override name = 'AofCorruptError';
}

/**
 * Runs every command in the file through `apply`. Returns how many commands ran.
 *
 * A crash can leave the last command half written. Like Redis' default (aof-load-truncated yes),
 * that incomplete tail is cut off the file and loading carries on: its command was never
 * acknowledged, because replies are sent only after the write. Damage anywhere else is an error.
 */
export function replayAof(
  path: string,
  apply: (argv: Buffer[]) => void,
): { commands: number; truncatedBytes: number } {
  if (!fs.existsSync(path)) return { commands: 0, truncatedBytes: 0 };
  const data = fs.readFileSync(path);
  const parser = new RespParser(false);

  let frames;
  try {
    frames = parser.feed(data);
  } catch (err) {
    throw new AofCorruptError(`bad format in ${path}: ${(err as Error).message}`);
  }
  // A transaction (MULTI ... EXEC) runs only once its EXEC is read.
  let tx: Buffer[][] | null = null;
  let txStart = 0;
  let position = 0;
  let commands = 0;
  for (const frame of frames) {
    const argv = toArgv(frame);
    if (argv === null || argv.length === 0) {
      throw new AofCorruptError(`bad format in ${path}: expected an array of bulk strings`);
    }
    const name = argv[0]!.toString('latin1').toLowerCase();
    if (name === 'multi') {
      tx = [];
      txStart = position;
    } else if (name === 'exec' && tx) {
      tx.forEach(apply);
      commands += tx.length;
      tx = null;
    } else if (tx) {
      tx.push(argv);
    } else {
      apply(argv);
      commands++;
    }
    position += encode(frame).length; // the file is ours, so written exactly as encode does
  }

  // Byte offsets come from re-encoding, so check them before cutting anything off the user's file.
  if (position !== data.length - parser.pending) {
    throw new AofCorruptError(`bad format in ${path}: commands not in the expected encoding`);
  }
  // A transaction a crash cut short is dropped whole, as Redis does, as is a half-written command.
  const keep = tx ? txStart : data.length - parser.pending;
  const truncatedBytes = data.length - keep;
  if (truncatedBytes > 0) fs.truncateSync(path, keep);
  return { commands, truncatedBytes };
}
