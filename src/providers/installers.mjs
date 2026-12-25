import { INSTALL_TIMEOUT_MS } from '#cli/constants.mjs';
import { versionOf, which } from '#cli/system.mjs';
import { npmEnv, runCommand } from '#core/process.mjs';

import { AGENTS } from './install-plan.mjs';
import { runInstallerScript } from './installer-download.mjs';

/** @import { InstallResult, InstallStep } from '#cli/types.d.ts' */

export {
  AGENTS,
  AGENT_NAMES,
  parseAgentList,
  planAgentInstall,
  stepCommand,
  userNpmPrefix,
} from './install-plan.mjs';
export { downloadHttps, runInstallerScript } from './installer-download.mjs';

/**
 * Runs the command of one install step.
 *
 * @param {InstallStep} step - The step
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {Promise<{ code: number | null, stderr: string, error?: string }>}
 * The outcome of the command
 */
const runInstall = (step, env) => {
  if (step.method === 'native') {
    return runInstallerScript(String(step.script), step.args, env);
  }

  return runCommand(step.command, step.args, {
    env,
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
};

/**
 * The version of an installed binary.
 *
 * @param {string | null} binary - The binary, null when it was not found
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {Promise<string | null>} The version line, or null
 */
const installedVersion = async (binary, env) => {
  if (!binary) {
    return null;
  }

  const version = await versionOf(binary, env);

  return version;
};

/**
 * Runs one install step and checks the binary answers `--version`.
 *
 * @param {InstallStep} step - The step
 * @param {NodeJS.ProcessEnv} baseEnv - The environment
 * @returns {Promise<InstallResult>} The outcome
 */
const runStep = async (step, baseEnv) => {
  const env = npmEnv({
    ...baseEnv,
    PATH: `${step.binDir}:${baseEnv.PATH ?? ''}`,
  });
  const outcome = await runInstall(step, env);
  const binary = await which(AGENTS[step.agent].binary, env);
  const version = await installedVersion(binary, env);
  const ok = outcome.code === 0 && version !== null;
  const error =
    (outcome.error ?? outcome.stderr.trim().split('\n').slice(-3).join(' ')) ||
    'installed binary does not run';

  return {
    agent: step.agent,
    method: step.method,
    ok,
    version,
    binary,
    ...(ok ? {} : { error }),
    login: AGENTS[step.agent].login,
  };
};

/**
 * Runs the plan, one agent at a time, and verifies each binary answers
 * `--version`.
 *
 * @param {InstallStep[]} steps - The plan
 * @param {{ env: NodeJS.ProcessEnv, onStep?: (step: InstallStep) => void }}
 * options - The environment and a progress callback
 * @returns {Promise<InstallResult[]>} One outcome per step
 */
export const runAgentInstall = async (steps, { env, onStep }) => {
  /** @type {InstallResult[]} */
  const results = [];

  for (const step of steps) {
    onStep?.(step);

    const result = await runStep(step, env);

    results.push(result);
  }

  return results;
};
