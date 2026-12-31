/**
 * What the agent user can do with a job, tried in its unit: read the launch
 * file, write the job folder, run the review sandbox and find the agent CLIs.
 */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';

import { createPaths } from '#core/paths.mjs';
import { runCommand } from '#core/process.mjs';

import {
  COMMAND_PROBE_TIMEOUT_MS,
  LAUNCH_FILE,
  SANDBOX_PROBE_STDERR_MAX,
} from './constants.mjs';
import { sandboxedCommand, socketFolders } from './sandbox-probe.mjs';

/** @import { AgentReply, AgentRequest } from './types.d.ts' */

/** What says how the node is set up, not what is wrong with one job. */
const NODE_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);

/**
 * Reads the launch file and makes a file beside it, as a wrapper does first.
 *
 * @param {string} home - Vespiary's home
 * @param {string} jobId - The job
 * @returns {Promise<NodeJS.ErrnoException | null>} What stopped it
 */
const openJob = async (home, jobId) => {
  const { dir } = createPaths(home).job(jobId);
  const file = join(dir, `.start-${randomUUID()}`);
  try {
    await readFile(join(dir, LAUNCH_FILE));
    await writeFile(file, '', { flag: 'wx' });
    await rm(file, { force: true });
    return null;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error);
  }
};

/**
 * Why no wrapper can start this job here. Anything else is left to the wrapper,
 * which reports it for this job alone.
 *
 * @param {string} home - Vespiary's home
 * @param {string} jobId - The job
 * @returns {Promise<string | null>} The system's own words, or null
 */
export const launchProblem = async (home, jobId) => {
  const error = await openJob(home, jobId);

  return error && NODE_CODES.has(error.code ?? '')
    ? error.message.slice(0, SANDBOX_PROBE_STDERR_MAX)
    : null;
};

/**
 * @param {string} command - A program, by name or path
 * @param {string} path - Where names are looked up
 * @returns {Promise<boolean>} Whether this user can run it
 */
export const findsCommand = async (command, path) => {
  const files = isAbsolute(command)
    ? [command]
    : path
        .split(delimiter)
        .filter(Boolean)
        .map(dir => join(dir, command));
  for (const file of files) {
    try {
      await access(file, constants.X_OK);
      return true;
    } catch {
      // The next folder may have it.
    }
  }

  return false;
};

/**
 * Runs nothing in the sandbox a review gets.
 *
 * @param {string} home - Vespiary's home
 * @param {string} jobId - The probe's job
 * @param {Record<string, string>} env - The environment a job gets
 * @returns {Promise<string | null>} Why it does not run, or null
 */
const sandboxProblem = async (home, jobId, env) => {
  const paths = createPaths(home);
  const hidden = await socketFolders(paths.run, env);
  const boxed = await sandboxedCommand(
    [paths.job(jobId).scratch],
    { command: 'true', args: [] },
    env,
    { hidden }
  );
  const result = await runCommand(boxed.command, boxed.args, {
    env,
    timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
  });
  if (result.code === 0) {
    return null;
  }

  const said = (result.error ?? result.stderr).trim().split('\n')[0];

  return (said || `exit code ${result.code}`).slice(
    0,
    SANDBOX_PROBE_STDERR_MAX
  );
};

/**
 * Tries what a job needs, on a job folder the daemon made for this.
 *
 * @param {string} home - Vespiary's home
 * @param {Extract<AgentRequest, { op: 'check' }>} request - The probe
 * @returns {Promise<NonNullable<AgentReply['check']>>} What does not work
 */
export const checkStart = async (home, { jobId, env, commands }) => {
  const error = await openJob(home, jobId);
  if (error) {
    const problem = error.message.slice(0, SANDBOX_PROBE_STDERR_MAX);

    return { problem, sandbox: null, missing: [] };
  }

  const sandbox = await sandboxProblem(home, jobId, env);
  const missing = [];
  for (const command of commands) {
    const found = await findsCommand(command, env.PATH ?? '');
    if (!found) {
      missing.push(command);
    }
  }

  return { problem: null, sandbox, missing };
};
