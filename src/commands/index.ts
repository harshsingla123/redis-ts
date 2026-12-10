import type { RespValue } from '../protocol/resp.js';

/** A command receives its arguments (without the command name) and returns a reply. */
export type CommandHandler = (args: Buffer[]) => RespValue;

/**
 * Command table, keyed by upper-case command name.
 */
// TODO: register handlers (PING, ECHO, GET, SET, ...).
export const commands = new Map<string, CommandHandler>();

/**
 * Looks up the command named by argv[0] and runs it.
 */
export function dispatch(_argv: Buffer[]): RespValue {
  // TODO: resolve the handler, check arity, return an error reply for unknown commands.
  throw new Error('Not implemented');
}
