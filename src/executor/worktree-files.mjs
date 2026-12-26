import { realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { pinChild, pinDirectory } from '#cluster/files/directory.mjs';
import { writeFileAtomic } from '#core/atomic-write.mjs';

/**
 * Writes a file into the Git folder of a worktree. On Linux the folder
 * is opened once, without following links, and the file goes into it. macOS and Windows have no agent user.
 *
 * @param {string} gitDir - `<shared Git folder>/worktrees/<name>`
 * @param {string} name - The file
 * @param {string} text - Its contents
 * @param {{ mode?: number }} [options] - The file mode, 0600 by default
 * @returns {Promise<void>}
 */
export const writeWorktreeFile = async (gitDir, name, text, options) => {
  if (process.platform !== 'linux') {
    await writeFileAtomic(join(gitDir, name), text, options);
    return;
  }

  await using stack = new AsyncDisposableStack();
  const worktrees = dirname(gitDir);
  // The path to the shared Git folder is the daemon's or the owner's.
  const common = await realpath(dirname(worktrees));
  let dir = await pinDirectory(stack, common);
  for (const folder of [worktrees, gitDir]) {
    dir = await pinChild(stack, join(dir, basename(folder)));
  }
  await writeFileAtomic(join(dir, name), text, options);
};
