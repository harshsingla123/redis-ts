/**
 * Skip list ordered by (score, member): the core of the sorted set (ZSET) type, as in Redis'
 * zskiplist. Each node sits on a random number of levels; higher levels skip over more nodes, so
 * search, insert and delete take O(log n) on average.
 *
 * Every forward pointer also stores its span: how many nodes it jumps over. Adding up spans on the
 * way down gives a node's rank, and walking by spans finds the node at a given rank, both in
 * O(log n). That is what makes ZRANK and ZRANGE by index fast.
 *
 * Members are latin1 strings (see the commands module), so `<` compares them byte by byte, like
 * Redis' memcmp. The caller must not insert a member twice; SortedSet takes care of that.
 */

const MAX_LEVEL = 32;
const P = 0.25; // chance of a node also appearing one level higher, same as Redis

interface Node {
  member: string;
  score: number;
  forward: (Node | null)[];
  span: number[];
}

const newNode = (level: number, score: number, member: string): Node => ({
  member,
  score,
  forward: new Array<Node | null>(level).fill(null),
  span: new Array<number>(level).fill(0),
});

/** True if the node sorts before (score, member). */
const before = (node: Node, score: number, member: string): boolean =>
  node.score < score || (node.score === score && node.member < member);

export class SkipList {
  private readonly head = newNode(MAX_LEVEL, 0, '');
  private level = 1;
  private count = 0;

  get length(): number {
    return this.count;
  }

  insert(score: number, member: string): void {
    const update: Node[] = [];
    const rank: number[] = [];
    let x = this.head;
    for (let i = this.level - 1; i >= 0; i--) {
      rank[i] = i === this.level - 1 ? 0 : (rank[i + 1] as number);
      for (let next = x.forward[i]; next && before(next, score, member); next = x.forward[i]) {
        rank[i] = (rank[i] as number) + (x.span[i] as number);
        x = next;
      }
      update[i] = x;
    }

    let level = 1;
    while (level < MAX_LEVEL && Math.random() < P) level++;
    if (level > this.level) {
      for (let i = this.level; i < level; i++) {
        rank[i] = 0;
        update[i] = this.head;
        this.head.span[i] = this.count;
      }
      this.level = level;
    }

    const node = newNode(level, score, member);
    const rank0 = rank[0] as number;
    for (let i = 0; i < level; i++) {
      const prev = update[i] as Node;
      node.forward[i] = prev.forward[i] as Node | null;
      prev.forward[i] = node;
      node.span[i] = (prev.span[i] as number) - (rank0 - (rank[i] as number));
      prev.span[i] = rank0 - (rank[i] as number) + 1;
    }
    // Levels above the new node now jump over one more node.
    for (let i = level; i < this.level; i++) (update[i] as Node).span[i]!++;
    this.count++;
  }

  remove(score: number, member: string): boolean {
    const update: Node[] = [];
    let x = this.head;
    for (let i = this.level - 1; i >= 0; i--) {
      for (let next = x.forward[i]; next && before(next, score, member); next = x.forward[i]) {
        x = next;
      }
      update[i] = x;
    }
    const target = x.forward[0];
    if (!target || target.score !== score || target.member !== member) return false;

    for (let i = 0; i < this.level; i++) {
      const prev = update[i] as Node;
      if (prev.forward[i] === target) {
        prev.span[i] = (prev.span[i] as number) + (target.span[i] as number) - 1;
        prev.forward[i] = target.forward[i] as Node | null;
      } else {
        prev.span[i]!--;
      }
    }
    while (this.level > 1 && this.head.forward[this.level - 1] === null) this.level--;
    this.count--;
    return true;
  }

  /** 0-based position of (score, member), or undefined if it is not in the list. */
  rank(score: number, member: string): number | undefined {
    let traversed = 0;
    let x = this.head;
    for (let i = this.level - 1; i >= 0; i--) {
      for (
        let next = x.forward[i];
        next && (before(next, score, member) || (next.score === score && next.member === member));
        next = x.forward[i]
      ) {
        traversed += x.span[i] as number;
        x = next;
      }
      if (x !== this.head && x.score === score && x.member === member) return traversed - 1;
    }
    return undefined;
  }

  /** Entries at positions start..stop (0-based, inclusive, already clamped to the list). */
  rangeByRank(start: number, stop: number): Array<[member: string, score: number]> {
    const result: Array<[string, number]> = [];
    if (start > stop || start >= this.count) return result;
    // Walk down by spans to the node just before position `start`.
    let traversed = 0;
    let x = this.head;
    for (let i = this.level - 1; i >= 0; i--) {
      for (let next = x.forward[i]; next && traversed + (x.span[i] as number) <= start;) {
        traversed += x.span[i] as number;
        x = next;
        next = x.forward[i];
      }
    }
    for (let node = x.forward[0], n = start; node && n <= stop; node = node.forward[0], n++) {
      result.push([node.member, node.score]);
    }
    return result;
  }

  /** Entries with min <= score <= max; an exclusive bound leaves out scores equal to it. */
  rangeByScore(
    min: number,
    max: number,
    minExclusive = false,
    maxExclusive = false,
  ): Array<[member: string, score: number]> {
    const aboveMin = (s: number) => (minExclusive ? s > min : s >= min);
    const belowMax = (s: number) => (maxExclusive ? s < max : s <= max);
    let x = this.head;
    for (let i = this.level - 1; i >= 0; i--) {
      for (let next = x.forward[i]; next && !aboveMin(next.score); next = x.forward[i]) x = next;
    }
    const result: Array<[string, number]> = [];
    for (let node = x.forward[0]; node && belowMax(node.score); node = node.forward[0]) {
      result.push([node.member, node.score]);
    }
    return result;
  }
}

/**
 * A sorted set: a map from member to score for O(1) lookups, plus the skip list for order,
 * the same pairing Redis uses.
 */
export class SortedSet {
  private readonly scores = new Map<string, number>();
  private readonly list = new SkipList();

  get size(): number {
    return this.scores.size;
  }

  score(member: string): number | undefined {
    return this.scores.get(member);
  }

  /** Adds the member or moves it to a new score. Returns true if it was not there before. */
  add(member: string, score: number): boolean {
    const old = this.scores.get(member);
    if (old === score) return false;
    if (old !== undefined) this.list.remove(old, member);
    this.list.insert(score, member);
    this.scores.set(member, score);
    return old === undefined;
  }

  remove(member: string): boolean {
    const score = this.scores.get(member);
    if (score === undefined) return false;
    this.list.remove(score, member);
    this.scores.delete(member);
    return true;
  }

  rank(member: string): number | undefined {
    const score = this.scores.get(member);
    return score === undefined ? undefined : this.list.rank(score, member);
  }

  rangeByRank(start: number, stop: number): Array<[member: string, score: number]> {
    return this.list.rangeByRank(start, stop);
  }

  rangeByScore(
    min: number,
    max: number,
    minExclusive: boolean,
    maxExclusive: boolean,
  ): Array<[member: string, score: number]> {
    return this.list.rangeByScore(min, max, minExclusive, maxExclusive);
  }
}
