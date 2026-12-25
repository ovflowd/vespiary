/**
 * Jobs can write to the snapshot repository's shared Git directory. Stage each
 * pull in a daemon-only directory so jobs cannot supply its index or lock file.
 * A random suffix prevents jobs from reserving the new directory's name.
 */
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { removeTree } from '#executor/remove-tree.mjs';

import { SNAPSHOT_INDEX_PREFIX } from './constants.mjs';

/** @import { Stats } from 'node:fs' */

/**
 * @param {Stats} info - The entry, not following a link
 * @returns {boolean} Whether the entry is a directory owned by the daemon
 */
const isOwn = info =>
  info.isDirectory() && info.uid === (process.geteuid?.() ?? info.uid);

/**
 * On platforms without effective user IDs, mode bits cannot establish privacy.
 *
 * @param {Stats} info - The folder
 * @returns {boolean} Whether group and other access are disabled where supported
 */
const isClosed = info =>
  process.geteuid === undefined || (info.mode & 0o077) === 0;

/**
 * Reuse the first private directory owned by the daemon. Other daemon-owned
 * directories, including any with group access, are candidates for removal.
 *
 * @param {string} gitDir - The Git folder
 * @returns {Promise<{ kept: string | null, spare: string[] }>} The folders
 */
const ownFolders = async gitDir => {
  const names = await readdir(gitDir);
  let kept = null;
  const spare = [];

  for (const name of names.toSorted()) {
    if (!name.startsWith(SNAPSHOT_INDEX_PREFIX)) {
      continue;
    }

    const path = join(gitDir, name);
    const info = await lstat(path).catch(() => null);

    if (info === null || !isOwn(info)) {
      continue;
    }

    if (kept === null && isClosed(info)) {
      kept = path;
    } else {
      spare.push(path);
    }
  }

  return { kept, spare };
};

/**
 * Makes the daemon's folder for the index. Only its owner can enter it.
 *
 * @param {string} gitDir - The Git folder
 * @returns {Promise<string>} The folder
 * @throws {Error} When the daemon may not write to the Git folder
 */
const makeFolder = async gitDir => {
  try {
    return await mkdtemp(join(gitDir, SNAPSHOT_INDEX_PREFIX));
  } catch (error) {
    const reason = /** @type {Error} */ (error).message;

    throw new Error(
      `no folder for the index of the snapshot in ${gitDir}: ${reason}. ` +
        "The daemon's user has to own that folder and be able to write to it.",
      { cause: error }
    );
  }
};

/**
 * Git treats a missing index as empty, so each snapshot includes only files
 * from this pull. The caller holds the repository's pull lock, so any index
 * lock left by a previous pull is stale.
 *
 * @param {string} repoDir - The snapshot repository
 * @returns {Promise<{ file: string, left: string[] }>} The index file for
 * `GIT_INDEX_FILE`, and folders of the daemon's own that it could not remove
 */
export const newIndex = async repoDir => {
  const gitDir = join(repoDir, '.git');
  const { kept, spare } = await ownFolders(gitDir);
  const left = [];

  for (const path of spare) {
    try {
      await removeTree(path);
    } catch {
      left.push(path);
    }
  }

  let dir = kept;
  if (dir === null) {
    dir = await makeFolder(gitDir);
  }

  const file = join(dir, 'index');
  await rm(file, { recursive: true, force: true });
  await rm(`${file}.lock`, { recursive: true, force: true });

  return { file, left };
};
