import { describe, expect, it } from 'vitest';
import { PubSub, globMatch, type Subscriber } from '../../src/pubsub/pubsub.js';

describe('globMatch (Redis pattern rules)', () => {
  it.each([
    ['h?llo', 'hello', true],
    ['h*llo', 'heeeello', true],
    ['h[ae]llo', 'hallo', true],
    ['h[^e]llo', 'hello', false],
    ['h[b-a]llo', 'hbllo', true], // a reversed range still works
    ['a\\*', 'a*', true],
    ['a\\*', 'ab', false],
    ['*', '', false], // as in Redis: * alone does not match an empty name
    ['news.*', 'news.', true], // a trailing * also matches nothing after a non-empty start
    ['[', '', false],
  ])('%s against %s', (pattern, text, expected) => {
    expect(globMatch(pattern, text)).toBe(expected);
  });
});

describe('PubSub', () => {
  it('counts one delivery per matching subscription, and forgets empty channels', () => {
    const pubsub = new PubSub();
    const got: unknown[] = [];
    const sub: Subscriber = {
      channels: new Set(),
      patterns: new Set(),
      deliver: (m) => got.push(m),
    };
    pubsub.subscribe(sub, 'channels', 'news');
    pubsub.subscribe(sub, 'patterns', 'n*');
    expect(pubsub.publish(Buffer.from('news'), Buffer.from('hi'))).toBe(2);
    expect(got).toHaveLength(2);
    pubsub.unsubscribe(sub, 'channels', 'news');
    pubsub.unsubscribe(sub, 'patterns', 'n*');
    expect(pubsub.channels()).toEqual([]);
    expect(pubsub.numpat()).toBe(0);
  });
});
