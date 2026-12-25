import { parse } from 'node:path';

import { gitEnvironmentFrom, gitTry } from '#executor/git.mjs';
import { compareVersions, extractVersion } from '#updates/versions.mjs';

/** The oldest supported Git, the first whose `merge-tree` takes `-X`. */
export const MIN_GIT_VERSION = '2.43';

/** The first Git whose `merge-tree` merges without a checkout. */
const MERGES_ALONE = '2.38';

/**
 * What an old Git breaks.
 *
 * @param {string | null | undefined} line - What `git --version` printed
 * @returns {string | null} The problem, or null when there is none or the
 * version is unknown
 */
export const oldGitProblem = line => {
  const version = extractVersion(line);
  if (!version || compareVersions(version, MIN_GIT_VERSION) >= 0) {
    return null;
  }
  const more =
    compareVersions(version, MERGES_ALONE) < 0
      ? ' Work whose target branch moved is not pushed either, and its reviews fail.'
      : '';
  return `Git ${version} is too old here, Vespiary needs ${MIN_GIT_VERSION} or newer. The merge queue cannot land work with it.${more}`;
};

/**
 * Checks the Git that jobs and the merge queue run.
 *
 * @param {NodeJS.ProcessEnv} env - The daemon's environment
 * @returns {Promise<string | null>} What is wrong with it, if anything
 */
export const installedGitProblem = async env => {
  // The version probe needs no checkout. The temp root can carry a sandbox
  // mount placeholder named .git.
  const options = {
    cwd: parse(process.cwd()).root,
    env: gitEnvironmentFrom(env),
  };
  const line = await gitTry(['--version'], options);
  return line === null
    ? `Git does not run here, Vespiary needs ${MIN_GIT_VERSION} or newer.`
    : oldGitProblem(line);
};
