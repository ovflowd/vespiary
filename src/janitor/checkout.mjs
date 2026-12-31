import { basename, join } from 'node:path';

import { pathExists } from '#core/file-entry.mjs';
import { HARDENED_GIT } from '#executor/constants.mjs';
import { assertLockedDown } from '#executor/repo-guard.mjs';

import { isDirectory } from './files.mjs';

/** @import { CommandRunner, JanitorPass } from './types.d.ts' */

/**
 * Why git may not run on a repository's worktrees: with a separate agent user,
 * an agent could set what it runs there.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} commonDir - The repository's git dir
 * @param {CommandRunner} git - Runs git
 * @returns {Promise<string | null>} The reason, or null when it may
 */
export const refusal = async ({ isolated }, commonDir, git) => {
  if (!isolated) {
    return null;
  }

  const context = {
    env: {},
    /**
     * @param {string[]} args - git's arguments
     * @returns {Promise<string | null>}
     * Git output, or null when the command fails.
     */
    probe: async args => {
      const { code, stdout } = await git([...HARDENED_GIT, ...args]);

      return code === 0 ? stdout : null;
    },
  };

  try {
    await assertLockedDown(context, commonDir);

    return null;
  } catch (error) {
    return /** @type {Error} */ (error).message;
  }
};

/**
 * How git runs on a registered worktree, with its git dirs pinned, or why it
 * must stay as it is: it is not registered, locked, or git may not run there.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {{ dir: string, commonDir: string }} worktree - The worktree and its
 * repository's git dir
 * @param {CommandRunner} git - Runs git
 * @returns {Promise<{ reason: string } | { reason: null, pinned: { cwd: string, env: Record<string, string> } }>}
 * The reason to keep it, else how git runs on it
 */
export const openCheckout = async (pass, { dir, commonDir }, git) => {
  const gitDir = join(commonDir, 'worktrees', basename(dir));
  const registered = await isDirectory(gitDir);
  if (!registered) {
    return { reason: 'kept: its repository does not list it' };
  }

  const locked = await pathExists(join(gitDir, 'locked'));
  if (locked) {
    return { reason: 'kept: locked' };
  }

  const refused = await refusal(pass, commonDir, git);
  if (refused) {
    return { reason: `kept: ${refused}` };
  }

  return {
    reason: null,
    pinned: {
      cwd: dir,
      env: { GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir, GIT_WORK_TREE: dir },
    },
  };
};
