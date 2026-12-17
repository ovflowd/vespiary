import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';
import { shellJoin, shellQuote } from '#core/shell.mjs';

import { INSTALL_TIMEOUT_MS } from '../constants.mjs';

/** @import { CommandResult, RunOptions } from '#core/types.d.ts' */
/** @import { GpuPlan, GpuStep, GpuStepResult } from '../types.d.ts' */

/**
 * @typedef {object} ApplyDeps
 * @property {boolean} isRoot - Whether this runs as root: only root runs
 * root steps, and nothing here ever asks for more
 * @property {NodeJS.ProcessEnv} env - The environment commands run in
 * @property {(command: string, args: string[], options: RunOptions) =>
 * Promise<CommandResult>} [run] - Runs a command, for tests
 * @property {(path: string, content: string) => Promise<void>} [write] -
 * Writes a file, for tests
 */

/**
 * The command root runs for a step meant for another user: `systemctl
 * --user` reaches that user's manager through `-M user@`, anything else goes
 * through runuser.
 *
 * @param {string[]} argv - The step's command
 * @param {string} user - The user
 * @returns {string[]} The command root runs
 */
const asUserArgv = (argv, user) =>
  argv[0] === 'systemctl' && argv[1] === '--user'
    ? ['systemctl', '--user', '-M', `${user}@`, ...argv.slice(2)]
    : ['runuser', '-u', user, '--', ...argv];

/**
 * The command a step runs, as the user running this.
 *
 * @param {GpuStep} step - The step
 * @param {string} user - The user a `user` step is for
 * @returns {string[]} The command
 */
const stepArgv = (step, user) =>
  step.as === 'user'
    ? asUserArgv(step.argv ?? [], user)
    : /** @type {string[]} */ (step.argv);

/**
 * A step as a command line someone can paste: `sudo` in front of what needs
 * root unless this already runs as root.
 *
 * @param {GpuStep} step - The step
 * @param {{ user: string, isRoot: boolean }} context - Whose Docker, and
 * whether this runs as root
 * @returns {string} The command line, or what to do by hand
 */
export const stepCommand = (step, { user, isRoot }) => {
  if (step.as === 'manual') {
    return step.text ?? '';
  }

  const sudo = step.as === 'self' || isRoot ? '' : 'sudo ';
  if (step.file) {
    const lines = step.file.content.trimEnd().split('\n').map(shellQuote);

    return `printf '%s\\n' ${lines.join(' ')} | ${sudo}tee ${shellQuote(step.file.path)} >/dev/null`;
  }

  if (step.as === 'user' && !isRoot && step.argv?.[0] !== 'systemctl') {
    return `sudo -u ${shellQuote(user)} ${shellJoin(step.argv ?? [])}`;
  }

  return `${sudo}${shellJoin(stepArgv(step, user))}`;
};

/**
 * Writes a file a step adds, and its folder.
 *
 * @param {string} path - The file
 * @param {string} content - Its text
 * @returns {Promise<void>}
 */
const writeStepFile = async (path, content) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, { mode: 0o644 });
};

/**
 * Runs one step.
 *
 * @param {GpuStep} step - The step
 * @param {{ user: string, deps: ApplyDeps }} context - Whose Docker, and
 * how to run
 * @returns {Promise<string | null>} Why it failed, or null
 */
const runStep = async (step, { user, deps }) => {
  if (step.file) {
    try {
      await (deps.write ?? writeStepFile)(step.file.path, step.file.content);

      return null;
    } catch (error) {
      return /** @type {Error} */ (error).message;
    }
  }

  const [command, ...args] = stepArgv(step, user);
  const result = await (deps.run ?? runCommand)(command, args, {
    env: { ...minimalEnv(deps.env), DEBIAN_FRONTEND: 'noninteractive' },
    timeoutMs: INSTALL_TIMEOUT_MS,
  });

  return result.code === 0 ? null : commandFailure(result);
};

/**
 * Runs a plan's steps in order until one needs root this does not have, is
 * left to a human or fails. Every step after that is returned as a command
 * to run, so nothing ever asks for a password.
 *
 * @param {GpuPlan} plan - The plan
 * @param {ApplyDeps} deps - Whether this is root, the environment, and fakes
 * @returns {Promise<GpuStepResult[]>} What happened to each step
 */
export const applyGpuPlan = async (plan, deps) => {
  const context = { user: plan.user, isRoot: deps.isRoot };
  /** @type {GpuStepResult[]} */
  const results = [];
  let blocked = false;
  for (const step of plan.steps) {
    const command = stepCommand(step, context);
    if (step.as === 'manual') {
      results.push({ id: step.id, status: 'manual', command });
      blocked = true;
      continue;
    }

    if (blocked || (step.as !== 'self' && !deps.isRoot)) {
      results.push({ id: step.id, status: 'pending', command });
      blocked = true;
      continue;
    }

    const error = await runStep(step, { user: plan.user, deps });
    if (error) {
      results.push({ id: step.id, status: 'failed', command, error });
      blocked = true;
      continue;
    }

    results.push({ id: step.id, status: 'ran', command });
  }

  return results;
};
