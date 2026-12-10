import { describe, expect, it } from 'vitest';
import { commands } from '../../src/commands/index.js';
import { RespParser, encode } from '../../src/protocol/resp.js';
import { DEFAULT_PORT } from '../../src/server.js';

// Placeholder: checks that the module layout loads. Replace with real tests as features land.
describe('project scaffold', () => {
  it('exposes the module entry points', () => {
    expect(DEFAULT_PORT).toBe(6380);
    expect(RespParser).toBeTypeOf('function');
    expect(encode).toBeTypeOf('function');
    expect(commands).toBeInstanceOf(Map);
  });
});
