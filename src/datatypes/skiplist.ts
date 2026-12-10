/**
 * Skip list ordered by (score, member): the core of the sorted set (ZSET) type.
 */
export class SkipList {
  get length(): number {
    // TODO
    throw new Error('Not implemented');
  }

  insert(_score: number, _member: string): void {
    // TODO: pick a random level and splice the node in at every level.
    throw new Error('Not implemented');
  }

  remove(_score: number, _member: string): boolean {
    // TODO
    throw new Error('Not implemented');
  }

  rank(_score: number, _member: string): number | undefined {
    // TODO: needs span counts on each forward pointer.
    throw new Error('Not implemented');
  }

  rangeByScore(_min: number, _max: number): Array<[member: string, score: number]> {
    // TODO
    throw new Error('Not implemented');
  }
}
