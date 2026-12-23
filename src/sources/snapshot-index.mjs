/**
 * The index a pull of a file project stages its snapshot in. The Git folder of
 * a snapshot repository is shared with jobs of another user, who may add
 * entries there and write what Git opens to their group. So a pull uses
 * neither `index` nor `index.lock` of that folder: its index is in a folder of
 * the daemon's own that nobody else can enter. Jobs cannot take the folder's
 * name first, since the end of it is random.
 */
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { removeTree } from '#executor/remove-tree.mjs';

import { SNAPSHOT_INDEX_PREFIX } from './constants.mjs';

/** @import { Stats } from 'node:fs' */

/**
 * Whether an entry is a folder that this process's user made.
 *
 * @param {Stats | null} info - The entry, not following a link
 * @returns {boolean} Whether it is the daemon's own
 */
const isOwn = info =>
  info !== null &&
  info.isDirectory() &&
  info.uid === (process.geteuid?.() ?? info.uid);

/**
 * Whether nobody but its owner can enter a folder. Without users, as on
 * Windows, the mode says nothing.
 *
 * @param {Stats} info - The folder
 * @returns {boolean} Whether it is closed
 */
const isClosed = info =>
  process.geteuid === undefined || (info.mode & 0o077) === 0;

/**
 * The daemon's own folders for the index in a Git folder: the closed one to
 * use, and those to remove. One that was opened to the group is not used
 * again, as anybody can have written to it.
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

    if (!isOwn(info)) {
      continue;
    }

    if (kept === null && isClosed(/** @type {Stats} */ (info))) {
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
    const dir = await mkdtemp(join(gitDir, SNAPSHOT_INDEX_PREFIX));

    return dir;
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
 * A new, empty index for one pull, so that the snapshot holds exactly what
 * was pulled. Git reads a missing index as an empty one. The caller holds the
 * repository's pull lock, so a lock file that a stopped Git left there is
 * nobody's.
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
