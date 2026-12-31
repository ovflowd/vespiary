import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { CONFIG_FOLDERS } from '#providers/constants.mjs';

import { reproductionModuleUrl } from './reproduce.mjs';

/** @import { WrapperRun } from './types.d.ts' */

/** The home the project's setup ran with, for checks that need what it put there. */
export const SETUP_HOME_ENV = 'VESPIARY_SETUP_HOME';

/**
 * The home and the temporary folder of a review's setup. It runs code of the
 * reviewed commit, so it may write there and in the export and nowhere else.
 *
 * @param {WrapperRun} run - Current attempt
 * @returns {Promise<string>} The folder
 */
export const setupHome = async run => {
  const home = await mkdtemp(join(run.files.scratch, 'setup-'));
  run.env[SETUP_HOME_ENV] = home;

  return home;
};

/**
 * Gives a review's CLI an empty home, made once nothing of its setup runs any
 * more. A setting that leads out of the attempt's folder stays: nothing in the
 * sandbox can write there.
 *
 * @param {WrapperRun} run - Current attempt
 * @returns {Promise<void>}
 */
export const freshHome = async ({ spec, env, files }) => {
  if (!spec.review) {
    return;
  }
  const home = await mkdtemp(join(files.scratch, 'home-'));
  if (spec.review.comparisons) {
    await installComparison(home, [
      spec.review.commit,
      ...spec.review.comparisons,
    ]);
  }
  env.HOME = home;
  // Codex needs its helper directory outside the temporary directory.
  // Both the fresh home and a staged login stay inside this attempt.
  if (spec.provider === 'codex') {
    const temp = await mkdtemp(join(files.scratch, 'tmp-'));
    Object.assign(env, { TMPDIR: temp, TMP: temp, TEMP: temp });
  }
  // The sandbox hides the one it names.
  delete env.XDG_RUNTIME_DIR;
  // Git's settings can hide lines from a diff, and checks can write a file of
  // them while the reviewer runs. What it needs is in the environment.
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_ATTR_NOSYSTEM = '1';
  env.npm_config_cache = join(home, '.npm');
  for (const [name, folder] of Object.entries(CONFIG_FOLDERS)) {
    const inside =
      env[name] && !relative(files.scratch, env[name]).startsWith('..');
    if (!env[name] || inside) {
      env[name] = join(home, folder);
      await mkdir(env[name], { recursive: true, mode: 0o700 });
    }
  }
};

/** The agent supplies only the test command. Keep the revision order from the
 * executor and use the same command runner as other jobs.
 * @param {string} home - Fresh review home
 * @param {(string|null)[]} pins - Validated revision IDs */
export async function installComparison(home, pins) {
  await writeFile(
    join(home, 'reproduce.mjs'),
    `import {reproduce} from ${JSON.stringify(reproductionModuleUrl)}\nawait reproduce(import.meta.dirname, ${JSON.stringify(pins)})\n`,
    { flag: 'wx', mode: 0o600 }
  );
}
