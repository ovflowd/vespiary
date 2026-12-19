import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join, parse, resolve, sep } from 'node:path';

import { forbidden } from '#core/errors.mjs';
import { isNotFound } from '#core/fs.mjs';

/** @import { Stats } from 'node:fs' */

/**
 * @returns {boolean} Whether the host supports Linux directory handles
 */
export const supportsAnchoredWalk = () => process.platform === 'linux';

/** A pathname recheck cannot detect a swap undone before disposal. */
export const requireAnchoredWalk = () => {
  if (!supportsAnchoredWalk()) {
    throw forbidden('shared files require Linux with /proc/self/fd');
  }
};

// Node does not expose Linux O_PATH. Search permission suffices for
// ancestors whose contents the daemon may not enumerate.
const pathOnly = 0x200000;
const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW | pathOnly;

/**
 * Rejects a replacement even if it is another ordinary directory.
 *
 * @param {Stats} expected - The original directory
 * @param {Stats} actual - Its current identity
 */
const compare = (expected, actual) => {
  if (
    !actual.isDirectory() ||
    expected.dev !== actual.dev ||
    expected.ino !== actual.ino
  ) {
    throw forbidden('directory changed while opening');
  }
};

/**
 * Pins one component so the next lookup starts at the open directory
 * even if its old name is replaced.
 *
 * @param {AsyncDisposableStack} stack - Lifetime of the traversal
 * @param {string} path - One name below a pinned parent
 * @param {Stats} [expected] - Identity observed by a listing
 * @returns {Promise<string>} Base for child lookups
 */
export const pinChild = async (stack, path, expected) => {
  requireAnchoredWalk();
  const before = await lstat(path);
  compare(expected ?? before, before);
  const opened = await open(path, flags);
  const handle = stack.use(opened);
  const info = await handle.stat();
  compare(before, info);

  return `/proc/self/fd/${handle.fd}`;
};

/**
 * Walks an absolute directory without following substituted ancestors.
 * Creation also proceeds one component at a time under a pinned parent.
 *
 * @param {AsyncDisposableStack} stack - Lifetime of the traversal
 * @param {string} directory - Directory to reach
 * @param {boolean} [create] - Create missing private folders
 * @returns {Promise<string>} Base for child lookups
 */
export const pinDirectory = async (stack, directory, create = false) => {
  requireAnchoredWalk();
  const absolute = resolve(directory);
  const { root } = parse(absolute);
  let base = root;
  for (const name of absolute.slice(root.length).split(sep).filter(Boolean)) {
    const path = join(base, name);
    try {
      base = await pinChild(stack, path);
    } catch (error) {
      if (!create || !isNotFound(error)) {
        throw error;
      }
      await mkdir(path, { mode: 0o700 }).catch(failure => {
        if (failure.code !== 'EEXIST') {
          throw failure;
        }
      });
      base = await pinChild(stack, path);
    }
  }
  return base;
};
