import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { join, parse, resolve, sep } from 'node:path';

import { forbidden } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';

/** @import { Stats } from 'node:fs' */

/**
 * @returns {boolean} Whether the host has a supported directory walk
 */
export const supportsAnchoredWalk = () =>
  ['linux', 'darwin', 'win32'].includes(process.platform);

/** A pathname recheck cannot detect a swap undone before disposal. */
export const requireAnchoredWalk = () => {
  if (!supportsAnchoredWalk()) {
    throw forbidden(
      'shared files require macOS, Windows or Linux with /proc/self/fd'
    );
  }
};

// Node does not expose Linux O_PATH. Search permission suffices for
// ancestors whose contents the daemon may not enumerate.
const pathOnly = 0x200000;
/** Opens a Linux folder, never a link to one, as the base for lookups. */
export const FOLDER_FLAGS =
  constants.O_DIRECTORY | constants.O_NOFOLLOW | pathOnly;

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
 * Reject desktop redirects at the point of use as well as during traversal.
 * @param {string} path - Directory about to be used
 */
export const checkDirectory = async path => {
  if (process.platform === 'linux') {
    return;
  }
  const canonical = await realpath(path);
  if (
    resolve(canonical) !== resolve(path) &&
    (process.platform !== 'win32' ||
      canonical.toLowerCase() !== path.toLowerCase())
  ) {
    throw forbidden('directory redirected while opening');
  }
};

/**
 * Pins a Linux component by descriptor. Desktop hosts check identities
 * instead and require a tree with trusted local writers.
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
  if (process.platform !== 'linux') {
    // Desktop roots must be private to trusted local writers. Node has no
    // openat here, so check the canonical path and directory identity again.
    await checkDirectory(path);
    stack.defer(async () => {
      const after = await lstat(path);
      compare(before, after);
    });
    return path;
  }
  const opened = await open(path, FOLDER_FLAGS);
  const handle = stack.use(opened);
  const info = await handle.stat();
  compare(before, info);

  return `/proc/self/fd/${handle.fd}`;
};

/**
 * Walks an absolute directory and creates missing components individually.
 *
 * @param {AsyncDisposableStack} stack - Lifetime of the traversal
 * @param {string} directory - Directory to reach
 * @param {boolean} [create] - Create missing private folders
 * @returns {Promise<string>} Base for child lookups
 */
export const pinDirectory = async (stack, directory, create = false) => {
  requireAnchoredWalk();
  // The system temporary directory on macOS often starts with /var.
  let absolute = resolve(directory);
  if (process.platform === 'darwin' && absolute.startsWith('/var/')) {
    const systemVar = await realpath('/var');
    absolute = join(systemVar, absolute.slice(5));
  }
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
