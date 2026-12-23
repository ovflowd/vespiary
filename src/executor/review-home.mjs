import { mkdir, mkdtemp } from 'node:fs/promises';
import { join, relative } from 'node:path';

/** @import { WrapperRun } from './types.d.ts' */

/**
 * Where each agent CLI keeps settings and logins below HOME. Named in full,
 * because a CLI prefers its variable and one from outside would lead it away.
 * The XDG ones are left alone: a check that needs what setup installed gets
 * there with another HOME, which they would override.
 */
const CONFIG_FOLDERS = Object.freeze({
  CLAUDE_CONFIG_DIR: '.claude',
  CODEX_HOME: '.codex',
  COPILOT_HOME: '.copilot',
  GROK_HOME: '.grok',
  OPENCODE_CONFIG_DIR: '.opencode',
});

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
  env.HOME = home;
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
