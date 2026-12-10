/** How often the AOF is flushed to disk, mirroring Redis' appendfsync option. */
export type FsyncPolicy = 'always' | 'everysec' | 'no';

/**
 * Append-only file: logs every write command so the keyspace can be rebuilt after a restart.
 */
export class AppendOnlyFile {
  constructor(
    readonly path: string,
    readonly fsync: FsyncPolicy = 'everysec',
  ) {}

  append(_argv: Buffer[]): Promise<void> {
    // TODO: encode the command as RESP and append it, honouring the fsync policy.
    throw new Error('Not implemented');
  }

  replay(_apply: (argv: Buffer[]) => void): Promise<number> {
    // TODO: read the file, apply each command, handle a truncated tail after a crash.
    throw new Error('Not implemented');
  }

  close(): Promise<void> {
    // TODO
    throw new Error('Not implemented');
  }
}
