import { Deque } from '../datatypes/deque.js';
import { SortedSet } from '../datatypes/skiplist.js';

/*
 * Memory accounting for maxmemory. Redis counts the bytes its allocator hands out; a JavaScript
 * program cannot see that per key, and the heap only shrinks when the garbage collector runs. So
 * redis-ts estimates each key's size from its contents, and compares the total with the limit.
 */

/** maxmemory-policy values, as in Redis, without the two LFU policies. */
export const EVICTION_POLICIES = [
  'noeviction',
  'allkeys-lru',
  'volatile-lru',
  'allkeys-random',
  'volatile-random',
  'volatile-ttl',
] as const;
export type EvictionPolicy = (typeof EVICTION_POLICIES)[number];

// Rough V8 costs of a key's map entries and of one element's object, on top of the raw bytes.
const KEY_OVERHEAD = 64;
const ITEM_OVERHEAD = 32;
const SAMPLE = 16;

/** Estimated bytes a key and its value take. */
export function sizeOf(key: string, value: unknown): number {
  return KEY_OVERHEAD + key.length + valueSize(value);
}

function valueSize(value: unknown): number {
  if (Buffer.isBuffer(value)) return value.length;
  if (value instanceof Deque) {
    return estimate(value.length, value as Deque<Buffer>, (b) => b.length);
  }
  if (value instanceof Map) {
    return estimate(value.size, value as Map<string, Buffer>, ([f, v]) => f.length + v.length);
  }
  if (value instanceof Set) return estimate(value.size, value as Set<string>, (m) => m.length);
  if (value instanceof SortedSet) {
    return estimate(value.size, value.rangeByRank(0, SAMPLE - 1), ([m]) => m.length + 8);
  }
  return 0;
}

/**
 * The size of `count` elements, from the average of the first few.
 * shortcut: a big collection's size is extrapolated from its first 16 elements, so measuring it
 * after each write is O(1); measure every element if the estimates prove too rough.
 */
function estimate<T>(count: number, items: Iterable<T>, size: (item: T) => number): number {
  let measured = 0;
  let n = 0;
  for (const item of items) {
    if (n === SAMPLE) break;
    measured += size(item);
    n++;
  }
  return n === 0 ? 0 : Math.round((measured / n + ITEM_OVERHEAD) * count);
}

const UNITS: Record<string, number> = {
  '': 1,
  b: 1,
  k: 1000,
  kb: 1024,
  m: 1000 ** 2,
  mb: 1024 ** 2,
  g: 1000 ** 3,
  gb: 1024 ** 3,
};

/** A size as Redis' config accepts it: 100, 100kb (1024s) or 100k (1000s). Null if invalid. */
export function parseBytes(text: string): number | null {
  const match = /^([0-9]+)([a-z]*)$/i.exec(text.trim());
  const unit = match ? UNITS[match[2]!.toLowerCase()] : undefined;
  return unit === undefined ? null : Number(match![1]) * unit;
}
