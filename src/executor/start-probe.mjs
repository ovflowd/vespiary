/**
 * What a job needs on this node, tried the way a job gets it: in a job folder
 * the daemon makes, by the agent user, in the agent unit.
 */
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { settingsInForce } from '#cluster/primary-rules.mjs';
import { PROVIDER_IDS } from '#config/constants.mjs';
import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { minimalEnv } from '#core/process.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';
import { runsProviderJobs } from '#services/nodes.mjs';

import { LAUNCH_FILE } from './constants.mjs';
import { chmodNoFollow, claimFolder } from './files.mjs';
import { requestAgent } from './isolation.mjs';
import { renewUnits } from './job-end.mjs';
import { findsCommand } from './launch-probe.mjs';
import { assertHooks } from './launcher-health.mjs';
import { removeTree } from './remove-tree.mjs';

/** @import { AgentReply, ExecutorRuntime, StartProbe } from './types.d.ts' */

/**
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Record<string, string>} The environment of a job, without what
 * belongs to one
 */
const probeEnv = runtime => {
  const { XDG_RUNTIME_DIR: _runtimeDir, ...env } = minimalEnv(runtime.baseEnv);

  return env;
};

/**
 * The CLIs of the enabled providers that the daemon finds. What it does not
 * find, `vespiary doctor` reports by itself.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<string[]>} The commands
 */
const agentCommands = async runtime => {
  const providers = await runtime.ctx.services.settings.get('providers');
  const { PATH = '' } = probeEnv(runtime);
  const commands = new Set();
  for (const id of PROVIDER_IDS) {
    const settings = providers[id];
    if (
      !settings.enabled ||
      !runsProviderJobs(process.platform, id) ||
      Object.hasOwn(LOCAL_RUNTIMES, id) ||
      !('command' in settings)
    ) {
      continue;
    }

    const found = await findsCommand(settings.command, PATH);
    if (found) {
      commands.add(settings.command);
    }
  }

  return [...commands];
};

/**
 * Makes a job folder as for a launch, has the agent user try it, and removes
 * it.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime, of an isolated node
 * @param {string[]} commands - The CLIs to look for
 * @returns {Promise<AgentReply['check']>} What the agent user found, undefined
 * from a launcher that does not try
 */
const askAgent = async (runtime, commands) => {
  const jobId = `probe-${randomUUID()}`;
  const { dir, scratch } = runtime.paths.job(jobId);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmodNoFollow(dir, 0o1770);
    await writeJsonAtomic(join(dir, LAUNCH_FILE), {}, { mode: 0o640 });
    await mkdir(scratch, { mode: 0o700 });
    await claimFolder(scratch, 0o770);
    const { check } = await requestAgent(
      /** @type {string} */ (runtime.isolation?.socket),
      { op: 'check', jobId, env: probeEnv(runtime), commands }
    );

    return check;
  } finally {
    await removeTree(dir);
  }
};

/**
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} said - What the system said
 * @returns {string} The problem and what to do
 */
const launchText = (runtime, said) =>
  `the agent user cannot start a job: ${said}. As root, run: ${renewUnits(runtime)}. It names a folder that keeps the agent user out, and writes the agent unit that lets jobs write their folders`;

/**
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<string | null>} Why Claude jobs get no gate here
 */
const hookProblem = async runtime => {
  const { security } = await settingsInForce(runtime.ctx);
  const providers = await runtime.ctx.services.settings.get('providers');
  if (
    !security.gate.enabled ||
    !providers.claude.enabled ||
    !runsProviderJobs(process.platform, 'claude')
  ) {
    return null;
  }

  try {
    assertHooks(runtime.paths.home);
    return null;
  } catch (error) {
    return /** @type {Error} */ (error).message;
  }
};

/**
 * What keeps a node from leasing: a job that the agent user cannot start, and
 * after jobs failed to start also hooks that are not safe.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<string | null>} The problem, or null
 */
export const startBlock = async runtime => {
  if (runtime.isolated) {
    // A try that itself fails, as with a launcher of an older Vespiary, says
    // nothing about jobs: only what it found keeps the node from leasing.
    const check = await askAgent(runtime, []).catch(error => {
      runtime.log.warn({ err: error }, 'could not try a job as the agent user');
    });
    if (check?.problem) {
      return launchText(runtime, check.problem);
    }
  }

  return runtime.flags.launchTripped ? hookProblem(runtime) : null;
};

/**
 * Tries everything a job needs, for `vespiary doctor`.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<StartProbe>} What does not work
 */
export const probeStart = async runtime => {
  const { isolated } = runtime;
  /** @type {string[]} */
  let commands = [];
  const problems = [];
  const hooks = await hookProblem(runtime);
  if (hooks) {
    problems.push(hooks);
  }
  if (!isolated) {
    return { problems, commands, isolated };
  }

  try {
    commands = await agentCommands(runtime);
    const check = await askAgent(runtime, commands);
    if (check?.problem) {
      problems.push(launchText(runtime, check.problem));
    }
    if (check?.sandbox) {
      problems.push(
        `the agent user cannot run the review sandbox, so reviews fail: ${check.sandbox}`
      );
    }
    if (check?.missing.length) {
      problems.push(
        `the agent user cannot run ${check.missing.join(', ')}, which the daemon finds: install it where every user can run it, or open the folders on the way to it`
      );
    }
    if (!check) {
      problems.push('the agent launcher did not try (an older vespiary?)');
    }
  } catch (error) {
    problems.push(
      `could not try a job as the agent user: ${/** @type {Error} */ (error).message}`
    );
  }

  return { problems, commands, isolated };
};
