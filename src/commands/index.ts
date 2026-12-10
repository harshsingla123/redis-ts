import { bulk, error, simple, type RespValue } from '../protocol/resp.js';

/** A command handler receives the full argv (argv[0] is the command name) and returns a reply. */
export type CommandHandler = (argv: Buffer[]) => RespValue;

export interface Command {
  /** Lower-case name, as Redis reports it in error messages. */
  name: string;
  /**
   * Redis' arity convention, counting the command name itself:
   * a positive number means exactly that many arguments, a negative number means at least -n.
   * PING is -1 (PING, PING msg), ECHO is 2 (ECHO msg).
   */
  arity: number;
  handler: CommandHandler;
}

const PONG = simple('PONG');

const commandList: Command[] = [
  {
    name: 'ping',
    arity: -1,
    handler: (argv) => {
      if (argv.length > 2) return wrongArity('ping');
      return argv.length === 2 ? bulk(argv[1] as Buffer) : PONG;
    },
  },
  {
    name: 'echo',
    arity: 2,
    handler: (argv) => bulk(argv[1] as Buffer),
  },
];

/** Command table, keyed by lower-case command name. */
export const commands = new Map<string, Command>(commandList.map((c) => [c.name, c]));

/**
 * Looks up the command named by argv[0], checks its arity and runs it.
 * Command names are case-insensitive: `ping`, `PING` and `PiNg` are the same command.
 */
export function dispatch(argv: Buffer[]): RespValue {
  const nameBytes = argv[0];
  if (nameBytes === undefined) return error('ERR empty command');

  const name = nameBytes.toString();
  const command = commands.get(name.toLowerCase());
  if (command === undefined) return unknownCommand(name, argv);

  const { arity } = command;
  if ((arity > 0 && argv.length !== arity) || (arity < 0 && argv.length < -arity)) {
    return wrongArity(command.name);
  }
  return command.handler(argv);
}

function wrongArity(name: string): RespValue {
  return error(`ERR wrong number of arguments for '${name}' command`);
}

/** Same text as Redis 7: the name as typed, then up to ~128 characters of arguments. */
function unknownCommand(name: string, argv: Buffer[]): RespValue {
  let args = '';
  for (let i = 1; i < argv.length && args.length < 128; i++) {
    args += `'${(argv[i] as Buffer).toString().slice(0, 128 - args.length)}' `;
  }
  return error(`ERR unknown command '${name.slice(0, 128)}', with args beginning with: ${args}`);
}
