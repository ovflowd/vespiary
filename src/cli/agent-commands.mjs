/**
 * The commands that run all the time: the wrapper of each job, the gate before
 * an agent's tool call, and the two signing programs. They start without the
 * rest of the CLI, so what they import must stay small (a test counts it).
 * Arguments other than those Vespiary and git pass get the whole CLI, and so
 * does an error to print.
 */
import { resolve } from 'node:path';

import { processIo } from './io.mjs';
import { handleStreamErrors } from './streams.mjs';

/** @import { Io } from './types.d.ts' */

/**
 * Runs a command with arguments it knows and gives its exit code.
 *
 * @typedef {(args: string[], io: Io) => Promise<number>} AgentCommand
 */

/**
 * Whether these are the arguments `gateHookArgv` writes into a hook.
 *
 * @param {string[]} args - The arguments after `gate`
 * @returns {boolean} True for `--scope <scope> --config <file>`
 */
const isHookCall = ([scopeOption, scope, configOption, file, ...rest]) =>
  scopeOption === '--scope' &&
  configOption === '--config' &&
  [scope, file].every(value => value && !value.startsWith('-')) &&
  rest.length === 0;

/**
 * Whether these are the arguments the daemon starts a job with.
 *
 * @param {string[]} args - The arguments after `exec-wrapper`
 * @returns {boolean} True for `--job <id> --home <dir>`
 */
const isJobStart = ([jobOption, id, homeOption, home, ...rest]) =>
  jobOption === '--job' &&
  homeOption === '--home' &&
  [id, home].every(value => value && !value.startsWith('-')) &&
  rest.length === 0;

/**
 * Whether the whole CLI would pass every argument on as it is. It takes a
 * leading `--` away.
 *
 * @param {string[]} args - The arguments after the command
 * @returns {boolean} True for what git passes to a signing program
 */
const isPassedWhole = ([first = '']) => /^-./.test(first) && first !== '--';

/** @type {AgentCommand} */
const execWrapper = async ([, jobId, , home], io) => {
  const { runExecWrapper } = await import('#executor/wrapper.mjs');
  const code = await runExecWrapper({
    jobId,
    home: resolve(io.cwd, home),
    env: io.env,
  });

  return code;
};

/** @type {AgentCommand} */
const gate = async ([, scope, , file], io) => {
  const { runGate } = await import('#security/gate.mjs');
  const code = await runGate({
    scope,
    configFile: resolve(io.cwd, file),
    stdin: io.stdin,
    stdout: io.stdout,
    env: io.env,
  });

  return code;
};

/** @type {AgentCommand} */
const sign = async (args, { env, stderr }) => {
  const { runSign } = await import('#security/signer.mjs');
  const code = await runSign({ args, env, stderr });

  return code;
};

/** @type {AgentCommand} */
const gitSign = async (args, { env, stdin, stdout, stderr }) => {
  const { runGitSign } = await import('#git/sign-client.mjs');
  const code = await runGitSign({ args, env, stdin, stdout, stderr });

  return code;
};

/**
 * @type {Map<string, { takes: (args: string[]) => boolean, run: AgentCommand }>}
 */
const COMMANDS = new Map([
  ['exec-wrapper', { takes: isJobStart, run: execWrapper }],
  ['gate', { takes: isHookCall, run: gate }],
  ['sign', { takes: isPassedWhole, run: sign }],
  ['git-sign', { takes: isPassedWhole, run: gitSign }],
]);

/**
 * Runs one of these commands and ends as the whole CLI does.
 *
 * @param {string[]} argv - The full `process.argv`
 * @param {{ exit: (code: number) => void }} options - How to end the process
 * at once
 * @returns {Promise<void>}
 */
export const runAgentCommand = async (argv, { exit }) => {
  const [name = '', ...args] = argv.slice(2);
  const command = COMMANDS.get(name);

  if (!command?.takes(args)) {
    const { run } = await import('./index.mjs');
    await run(argv, { exit });

    return;
  }

  handleStreamErrors(exit);

  const io = processIo();
  let code;

  try {
    code = await command.run(args, io);
  } catch (error) {
    const { reportFailure } = await import('./index.mjs');
    code = reportFailure(io, error);
  }

  if (code !== 0) {
    process.exitCode = code;
  }
};
