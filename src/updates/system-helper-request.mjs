import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';

import { RELEASE } from './package-release.mjs';
import { checkNodeVersion } from './system-helper-node.mjs';

/** @import { Stats } from 'node:fs' */
/** @import { FileHandle } from 'node:fs/promises' */

/** The version of the request, result and config files. */
export const HELPER_PROTOCOL = 2;

/**
 * Vespiary's own system dependencies on Debian and Ubuntu: the tools doctor
 * and the bare-metal guide ask for (git, tmux, bubblewrap, the OpenSSH
 * client), Node.js from the distribution or NodeSource, whose repositories
 * keep to one major line, the libraries and certificates Node.js and git
 * need, rootless Docker's and the runner units' helpers (uidmap, polkitd),
 * and the git hosts' CLIs. A running daemon keeps the Node.js it started
 * with until it restarts. Docker and Ollama are left out on purpose:
 * replacing them stops what runs on them.
 */
export const ALLOWED_PACKAGES = Object.freeze([
  'bubblewrap',
  'ca-certificates',
  'gh',
  'git',
  'glab',
  'libatomic1',
  'nodejs',
  'openssh-client',
  'polkitd',
  'tmux',
  'uidmap',
]);

/** The largest request file read, in bytes. */
export const MAX_REQUEST_BYTES = 4096;

const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{0,63}$/;
const REQUEST_ID = /^[\w-]{1,100}$/;

/** A request the helper refuses, with why. */
export class HelperError extends Error {}

/**
 * Checks the request file's metadata: a regular file, not a link, owned by
 * the daemon's user, writable by no one else, and small.
 *
 * @param {Stats} info - The open file's stat
 * @param {number} uid - The daemon's user id
 * @returns {void}
 */
export const checkRequestStat = (info, uid) => {
  if (!info.isFile()) {
    throw new HelperError('the request is not a regular file');
  }

  if (info.uid !== uid) {
    throw new HelperError(
      `the request is owned by uid ${info.uid}, not ${uid}`
    );
  }

  if ((info.mode & 0o022) !== 0) {
    throw new HelperError('the request is writable by group or others');
  }

  if (info.nlink !== 1) {
    throw new HelperError('the request has other hard links');
  }

  if (info.size > MAX_REQUEST_BYTES) {
    throw new HelperError('the request is too large');
  }
};

/**
 * @typedef {{ id: string, packages: string[] } | { id: string, node: string } | {id:string, vespiary:string}}
 * HelperRequest
 */

/**
 * @param {unknown} value - Requested version
 * @returns {boolean}
 * Whether the value is a bounded release version accepted by the helper.
 */
const validVersion = value =>
  typeof value === 'string' && value.length <= 64 && RELEASE.test(value);

/**
 * Accepts exactly one allowlisted package set or a pinned Node.js or
 * Vespiary release. The daemon cannot supply a URL or command.
 *
 * @param {string} text - The file's contents
 * @returns {HelperRequest} The request
 */
export const parseRequest = text => {
  let value;

  try {
    value = JSON.parse(text);
  } catch {
    throw new HelperError('the request is not JSON');
  }

  const keys = value && typeof value === 'object' ? Object.keys(value) : [];
  const shape = keys.toSorted().join();

  if (
    Array.isArray(value) ||
    (shape !== 'id,version,vespiary' &&
      shape !== 'id,packages,version' &&
      shape !== 'id,node,version')
  ) {
    throw new HelperError(
      'the request must have exactly id, version and one of packages, node or vespiary'
    );
  }

  if (value.version !== HELPER_PROTOCOL) {
    throw new HelperError(`the request is not version ${HELPER_PROTOCOL}`);
  }

  if (typeof value.id !== 'string' || !REQUEST_ID.test(value.id)) {
    throw new HelperError('the request id is malformed');
  }

  if ('vespiary' in value) {
    if (!validVersion(value.vespiary)) {
      throw new HelperError('Invalid Vespiary release');
    }
    return { id: value.id, vespiary: value.vespiary };
  }
  if ('node' in value) {
    const node = checkNodeVersion(value.node);

    if (!node) {
      throw new HelperError('the request names no exact Node.js version');
    }

    return { id: value.id, node };
  }

  return { id: value.id, packages: checkPackages(value.packages) };
};

/**
 * Checks the requested packages against the allowlist.
 *
 * @param {unknown} packages - What the request names
 * @returns {string[]} The packages
 */
export const checkPackages = packages => {
  if (!Array.isArray(packages) || packages.length === 0) {
    throw new HelperError('the request names no packages');
  }

  if (packages.length > ALLOWED_PACKAGES.length) {
    throw new HelperError('the request names too many packages');
  }

  for (const name of packages) {
    if (typeof name !== 'string' || !PACKAGE_NAME.test(name)) {
      throw new HelperError('the request names a malformed package');
    }

    if (!ALLOWED_PACKAGES.includes(name)) {
      throw new HelperError(`${name} is not a package Vespiary may upgrade`);
    }
  }

  if (new Set(packages).size !== packages.length) {
    throw new HelperError('the request names a package twice');
  }

  return packages;
};

/**
 * Opens the request for reading without following a link; a link swapped in
 * since the path was checked, or a request gone, is refused like any other.
 *
 * @param {string} path - The request file
 * @returns {Promise<FileHandle>} The open file
 */
const openRequest = async path => {
  try {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );

    return handle;
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;

    if (code === 'ELOOP') {
      throw new HelperError('the request is a link');
    }

    if (code === 'ENOENT') {
      throw new HelperError('there is no request');
    }

    throw error;
  }
};

/**
 * Reads the request without following a link anywhere in its path, and
 * checks the open file before reading a byte of it.
 *
 * @param {{ request: string, uid: number }} config - Where the request is and
 * whose it must be
 * @returns {Promise<HelperRequest>} The request
 */
export const readRequest = async config => {
  let real;

  try {
    real = await realpath(config.request);
  } catch {
    throw new HelperError('there is no request');
  }

  if (real !== config.request) {
    throw new HelperError('the request path goes through a link');
  }

  await using handle = await openRequest(config.request);
  const info = await handle.stat();

  checkRequestStat(info, config.uid);

  // Never more than the limit, even when the file grew since the stat.
  const buffer = Buffer.alloc(MAX_REQUEST_BYTES + 1);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);

  if (bytesRead > MAX_REQUEST_BYTES) {
    throw new HelperError('the request is too large');
  }

  return parseRequest(buffer.toString('utf8', 0, bytesRead));
};
