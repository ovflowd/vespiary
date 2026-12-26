import { accessSync, constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';

/** @import { OpenedEntry } from './types.d.ts' */

const NO_FOLLOW_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const GONE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

/**
 * Whether an error says the path does not exist.
 *
 * @param {unknown} error - The thrown value
 * @returns {boolean} True for ENOENT
 */
export const isNotFound = error =>
  /** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT';

/**
 * Best-effort probe for synchronous startup and command selection. An
 * inaccessible path counts as absent, including a dangling symlink.
 *
 * @param {string} path - Candidate path
 * @returns {boolean} Whether the path is accessible
 */
export const pathExistsSync = path => {
  try {
    accessSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Whether a path exists (following symlinks).
 *
 * @param {string} path - The path to check
 * @returns {Promise<boolean>} True when it exists
 */
export const pathExists = async path => {
  try {
    await stat(path);

    return true;
  } catch (error) {
    if (isNotFound(error)) {
      return false;
    }

    throw error;
  }
};

/**
 * Opens a regular file or directory without following a symlink, or returns
 * null when the path is missing, a symlink or something else (a FIFO would
 * block the reader forever). For paths an agent can write: job directories,
 * worktrees, shared repositories.
 *
 * @param {string} path - The path to open
 * @param {'file' | 'directory'} kind - What the path must be
 * @returns {Promise<OpenedEntry | null>} The open handle and its stat, which
 * the caller closes, or null
 */
export const openNoFollow = async (path, kind) => {
  await using stack = new AsyncDisposableStack();
  let handle;

  try {
    const opened = await open(path, NO_FOLLOW_FLAGS);

    handle = stack.use(opened);
  } catch (error) {
    if (GONE.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? '')) {
      return null;
    }

    throw error;
  }

  const info = await handle.stat();
  const wanted = kind === 'file' ? info.isFile() : info.isDirectory();

  if (!wanted) {
    return null;
  }

  stack.move();

  return { handle, size: info.size, uid: info.uid, mode: info.mode };
};
