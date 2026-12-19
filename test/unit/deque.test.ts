import { describe, expect, it } from 'vitest';
import { Deque } from '../../src/datatypes/deque.js';

describe('Deque', () => {
  it('keeps order through pushes and pops at both ends, across growing and shrinking', () => {
    // A plain array does the same operations the slow way; the two must always agree.
    const deque = new Deque<number>();
    const array: number[] = [];
    let seed = 1;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;

    for (let step = 0; step < 20_000; step++) {
      const r = random();
      // Pushes win early so the list grows past several resizes, then pops win so it shrinks.
      const pushBias = step < 10_000 ? 0.6 : 0.4;
      if (r < pushBias / 2) {
        deque.pushFront(step);
        array.unshift(step);
      } else if (r < pushBias) {
        deque.pushBack(step);
        array.push(step);
      } else if (r < pushBias + (1 - pushBias) / 2) {
        expect(deque.popFront()).toBe(array.shift());
      } else {
        expect(deque.popBack()).toBe(array.pop());
      }
      expect(deque.length).toBe(array.length);
    }
    expect([...deque]).toEqual(array);
    expect(deque.slice(1, 4)).toEqual(array.slice(1, 4));
  });

  it('returns undefined when popping an empty deque', () => {
    const deque = new Deque<string>();
    expect(deque.popFront()).toBeUndefined();
    expect(deque.popBack()).toBeUndefined();
    expect(deque.length).toBe(0);
  });
});
