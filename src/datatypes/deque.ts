/**
 * A double-ended queue for Redis lists: adding or removing at either end takes the same short
 * time however long the list is. A plain array cannot do that at the front: `unshift` and
 * `shift` move every other element one place along.
 *
 * It is a ring buffer. Items sit in a fixed-size array, and `head` is where the first one is.
 * Adding to the front moves `head` back one slot instead of moving the items; positions wrap
 * around the end of the array, so the free slots before `head` and after the last item are the
 * same gap. When the array is full it is copied, in order, into one twice the size.
 *
 *   slots:  [ c | d | _ | _ | a | b ]      head = 4, length = 4: the list is a b c d
 */
export class Deque<T> implements Iterable<T> {
  private slots: (T | undefined)[] = new Array<T | undefined>(MIN_CAPACITY);
  private head = 0;
  private count = 0;

  get length(): number {
    return this.count;
  }

  pushFront(item: T): void {
    if (this.count === this.slots.length) this.resize(this.slots.length * 2);
    this.head = this.wrap(this.head - 1);
    this.slots[this.head] = item;
    this.count++;
  }

  pushBack(item: T): void {
    if (this.count === this.slots.length) this.resize(this.slots.length * 2);
    this.slots[this.wrap(this.head + this.count)] = item;
    this.count++;
  }

  popFront(): T | undefined {
    if (this.count === 0) return undefined;
    const item = this.slots[this.head];
    this.slots[this.head] = undefined; // let the item be garbage-collected
    this.head = this.wrap(this.head + 1);
    this.count--;
    this.shrinkIfMostlyEmpty();
    return item;
  }

  popBack(): T | undefined {
    if (this.count === 0) return undefined;
    const last = this.wrap(this.head + this.count - 1);
    const item = this.slots[last];
    this.slots[last] = undefined;
    this.count--;
    this.shrinkIfMostlyEmpty();
    return item;
  }

  /** Items from index `start` up to, not including, `end` (cut to the length), like Array.slice. */
  slice(start: number, end: number): T[] {
    const out: T[] = [];
    for (let i = Math.max(0, start); i < Math.min(end, this.count); i++)
      out.push(this.slots[this.wrap(this.head + i)] as T);
    return out;
  }

  *[Symbol.iterator](): Iterator<T> {
    for (let i = 0; i < this.count; i++) yield this.slots[this.wrap(this.head + i)] as T;
  }

  /** A position in the slots array, wrapped around both ends. */
  private wrap(index: number): number {
    const size = this.slots.length;
    return ((index % size) + size) % size;
  }

  /** A list that shrank a lot gives memory back, as Redis does. */
  private shrinkIfMostlyEmpty(): void {
    if (this.slots.length > MIN_CAPACITY && this.count < this.slots.length / 4) {
      this.resize(this.slots.length / 2);
    }
  }

  /** Copies the items, in order, to the start of a new array of `capacity` slots. */
  private resize(capacity: number): void {
    const slots = new Array<T | undefined>(capacity);
    for (let i = 0; i < this.count; i++) slots[i] = this.slots[this.wrap(this.head + i)];
    this.slots = slots;
    this.head = 0;
  }
}

const MIN_CAPACITY = 8;
