import { describe, expect, it } from 'vitest';
import { SkipList, SortedSet } from '../../src/datatypes/skiplist.js';

type Entry = [member: string, score: number];
const order = (a: Entry, b: Entry) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

describe('SkipList', () => {
  it('orders by score, then by member', () => {
    const list = new SkipList();
    list.insert(2, 'b');
    list.insert(1, 'z');
    list.insert(2, 'a');
    list.insert(-Infinity, 'low');
    expect(list.rangeByRank(0, 3)).toEqual([
      ['low', -Infinity],
      ['z', 1],
      ['a', 2],
      ['b', 2],
    ]);
  });

  it('matches a sorted array through thousands of random inserts and removes', () => {
    const list = new SkipList();
    let model: Entry[] = [];
    for (let step = 0; step < 4000; step++) {
      const member = `m${Math.floor(Math.random() * 300)}`;
      const existing = model.find((e) => e[0] === member);
      if (existing) {
        expect(list.remove(existing[1], member)).toBe(true);
        model = model.filter((e) => e !== existing);
      } else {
        const score = Math.floor(Math.random() * 50); // many ties, to exercise member order
        list.insert(score, member);
        model.push([member, score]);
        model.sort(order);
      }

      if (step % 97 === 0 || step === 3999) {
        expect(list.length).toBe(model.length);
        expect(list.rangeByRank(0, model.length - 1)).toEqual(model);
        model.forEach(([m, s], i) => expect(list.rank(s, m)).toBe(i));
        const a = Math.floor(Math.random() * model.length);
        const b = a + Math.floor(Math.random() * 20);
        expect(list.rangeByRank(a, Math.min(b, model.length - 1))).toEqual(model.slice(a, b + 1));
        expect(list.rangeByScore(10, 20, true, false)).toEqual(
          model.filter(([, s]) => s > 10 && s <= 20),
        );
      }
    }
    expect(list.remove(999, 'nope')).toBe(false);
    expect(list.rank(999, 'nope')).toBeUndefined();
  });
});

describe('SortedSet', () => {
  it('moves a member when its score changes', () => {
    const z = new SortedSet();
    expect(z.add('a', 1)).toBe(true);
    expect(z.add('b', 2)).toBe(true);
    expect(z.add('a', 3)).toBe(false);
    expect(z.rangeByRank(0, 1)).toEqual([
      ['b', 2],
      ['a', 3],
    ]);
    expect(z.rank('a')).toBe(1);
    expect(z.remove('a')).toBe(true);
    expect(z.remove('a')).toBe(false);
    expect(z.size).toBe(1);
  });
});
