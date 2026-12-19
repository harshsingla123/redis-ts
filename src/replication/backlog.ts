/**
 * The replication backlog: a fixed-size ring buffer holding the most recent bytes of the
 * replication stream, so a replica that briefly lost its link can be sent only what it missed.
 *
 * Offsets count bytes of the stream since the replication ID began. `offset` is the total so far;
 * like Redis, a byte's position is 1-based, so the next byte to arrive is `offset + 1`.
 */
export class Backlog {
  private readonly buffer: Buffer;
  /** Index in `buffer` of the oldest byte held. */
  private start = 0;
  /** How many bytes are held, at most `size`. */
  private held = 0;

  constructor(
    readonly size: number,
    public offset = 0,
  ) {
    this.buffer = Buffer.alloc(size);
  }

  /** Offset of the oldest byte still held. */
  get firstOffset(): number {
    return this.offset - this.held + 1;
  }

  append(data: Buffer): void {
    this.offset += data.length;
    if (data.length >= this.size) {
      data.copy(this.buffer, 0, data.length - this.size);
      this.start = 0;
      this.held = this.size;
      return;
    }
    const end = (this.start + this.held) % this.size;
    const first = Math.min(data.length, this.size - end);
    data.copy(this.buffer, end, 0, first);
    data.copy(this.buffer, 0, first); // the rest wraps around to the front
    const overflow = Math.max(0, this.held + data.length - this.size);
    this.start = (this.start + overflow) % this.size;
    this.held = Math.min(this.size, this.held + data.length);
  }

  /**
   * The bytes from `from` (the first byte a replica is missing) to the end, or null if they are no
   * longer all held. `offset + 1` means the replica is up to date: an empty buffer.
   */
  since(from: number): Buffer | null {
    if (from < this.firstOffset || from > this.offset + 1) return null;
    const count = this.offset + 1 - from;
    const begin = (this.start + this.held - count) % this.size;
    if (begin + count <= this.size) return Buffer.from(this.buffer.subarray(begin, begin + count));
    return Buffer.concat([
      this.buffer.subarray(begin),
      this.buffer.subarray(0, count - (this.size - begin)),
    ]);
  }

  /** Forgets every byte and starts again at `offset`, as after a full resynchronisation. */
  reset(offset: number): void {
    this.offset = offset;
    this.start = 0;
    this.held = 0;
  }
}
