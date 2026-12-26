import { join, sep } from 'node:path';

import { minimalEnv } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';
import { AGENTS, planAgentInstall } from '#providers/install-plan.mjs';
import { ROOT_RUNS } from '#updates/constants.mjs';

/** @import { InstallKind, UpdatesDeps } from './types.d.ts' */

/**
 * @typedef {object} HowInstalled
 * @property {InstallKind} install - How it was installed
 * @property {boolean} applicable - Whether the daemon may update it
 * @property {string | null} command - What to run by hand
 * @property {string | null} note - Why, when it is not obvious
 */

/**
 * Whether every path is writable by the daemon.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string[]} paths - The paths
 * @returns {Promise<boolean>} True when all are
 */
export const allWritable = async (deps, paths) => {
  for (const path of paths) {
    const ok = await deps.writable(path);

    if (!ok) {
      return false;
    }
  }

  return true;
};

/**
 * The npm prefix a package was installed under, from a file inside it.
 *
 * @param {string} real - A resolved path inside the package
 * @param {string} name - The package name
 * @returns {string | null} The prefix, or null when it is not in one
 */
export const npmPrefixOf = (real, name) => {
  const marker = `${sep}lib${sep}node_modules${sep}${name}${sep}`;
  const at = `${real}${sep}`.indexOf(marker);

  return at === -1 ? null : real.slice(0, at);
};

/**
 * How an npm-installed package can be updated: by the daemon when it owns the
 * prefix, else by hand (with sudo when root owns it).
 *
 * @param {UpdatesDeps} deps - The system
 * @param {{ prefix: string, name: 'claude' | 'codex', version: string }}
 * target - The prefix, the agent and the version to install
 * @returns {Promise<HowInstalled>} How
 */
export const npmInstall = async (deps, { prefix, name, version }) => {
  const [step] = planAgentInstall([{ name, version }], {
    method: 'npm',
    prefix,
    env: minimalEnv(deps.env),
  });
  const modules = join(prefix, 'lib', 'node_modules');
  const owned = await allWritable(deps, [
    join(modules, AGENTS[name].npm),
    modules,
    step.binDir,
  ]);
  const command = shellJoin([step.command, ...step.args]);

  return {
    install: 'npm',
    applicable: owned,
    command: owned ? command : `${ROOT_RUNS.join(' ')} ${command}`,
    note: owned ? null : `${prefix} is not writable by the daemon`,
  };
};
