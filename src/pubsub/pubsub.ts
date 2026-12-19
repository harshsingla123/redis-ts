import type { RespValue } from '../protocol/resp.js';

/**
 * Publish/subscribe: messages go to whoever is subscribed at that moment, and are not stored.
 * Channel and pattern names are latin1 strings, so any bytes work, as for keys.
 */

/** A connection's subscriptions, and how to push a message to it. */
export interface Subscriber {
  readonly channels: Set<string>;
  readonly patterns: Set<string>;
  deliver(message: RespValue): void;
}

export type Kind = 'channels' | 'patterns';

export class PubSub {
  private readonly subscribers: Record<Kind, Map<string, Set<Subscriber>>> = {
    channels: new Map(),
    patterns: new Map(),
  };

  subscribe(sub: Subscriber, kind: Kind, name: string): void {
    sub[kind].add(name);
    let set = this.subscribers[kind].get(name);
    if (set === undefined) this.subscribers[kind].set(name, (set = new Set()));
    set.add(sub);
  }

  unsubscribe(sub: Subscriber, kind: Kind, name: string): void {
    sub[kind].delete(name);
    const set = this.subscribers[kind].get(name);
    set?.delete(sub);
    if (set?.size === 0) this.subscribers[kind].delete(name);
  }

  /** Sends the message to every matching subscriber; returns how many deliveries were made. */
  publish(channel: Buffer, message: Buffer): number {
    const name = channel.toString('latin1');
    let count = 0;
    for (const sub of this.subscribers.channels.get(name) ?? []) {
      sub.deliver(array('message', channel, message));
      count++;
    }
    for (const [pattern, subs] of this.subscribers.patterns) {
      if (!globMatch(pattern, name)) continue;
      for (const sub of subs) {
        sub.deliver(array('pmessage', Buffer.from(pattern, 'latin1'), channel, message));
        count++;
      }
    }
    return count;
  }

  /** PUBSUB CHANNELS: channels with at least one subscriber, optionally matching a pattern. */
  channels(pattern?: string): string[] {
    const all = [...this.subscribers.channels.keys()];
    return pattern === undefined ? all : all.filter((c) => globMatch(pattern, c));
  }

  numsub(channel: string): number {
    return this.subscribers.channels.get(channel)?.size ?? 0;
  }

  /** PUBSUB NUMPAT: distinct patterns with at least one subscriber. */
  numpat(): number {
    return this.subscribers.patterns.size;
  }
}

const array = (...items: (string | Buffer)[]): RespValue => ({
  type: 'array',
  value: items.map((v) => ({ type: 'bulk', value: Buffer.isBuffer(v) ? v : Buffer.from(v) })),
});

/**
 * Glob-style matching, ported from Redis' stringmatchlen so edge cases agree: `*`, `?`, `[abc]`,
 * `[^a-z]` and `\` escapes. Like Redis, `*` does not match an empty string on its own.
 */
export function globMatch(pattern: string, text: string): boolean {
  let giveUp = false; // a `*` already failed at every later position, so shorter tries fail too
  const match = (p: number, s: number, nesting: number): boolean => {
    if (nesting > 1000) return false;
    while (p < pattern.length && s < text.length) {
      const c = pattern[p];
      if (c === '*') {
        while (pattern[p + 1] === '*') p++;
        if (p === pattern.length - 1) return true;
        for (; s < text.length; s++) {
          if (match(p + 1, s, nesting + 1)) return true;
          if (giveUp) return false;
        }
        giveUp = true;
        return false;
      } else if (c === '?') {
        s++;
      } else if (c === '[') {
        p++;
        const not = pattern[p] === '^';
        if (not) p++;
        let matched = false;
        for (;;) {
          if (pattern[p] === '\\' && pattern.length - p >= 2) {
            p++;
            if (pattern[p] === text[s]) matched = true;
          } else if (pattern[p] === ']') {
            break;
          } else if (p >= pattern.length) {
            p--; // an unclosed `[` ends the pattern
            break;
          } else if (pattern.length - p >= 3 && pattern[p + 1] === '-') {
            const [lo, hi] = [pattern.charCodeAt(p), pattern.charCodeAt(p + 2)].sort(
              (a, b) => a - b,
            );
            const ch = text.charCodeAt(s);
            if (ch >= lo! && ch <= hi!) matched = true;
            p += 2;
          } else if (pattern[p] === text[s]) {
            matched = true;
          }
          p++;
        }
        if (matched === not) return false;
        s++;
      } else {
        if (c === '\\' && pattern.length - p >= 2) p++;
        if (pattern[p] !== text[s]) return false;
        s++;
      }
      p++;
      if (s === text.length) {
        while (pattern[p] === '*') p++;
        break;
      }
    }
    return p === pattern.length && s === text.length;
  };
  return match(0, 0, 0);
}
