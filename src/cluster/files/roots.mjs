import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { DAY_MS } from '#core/constants.mjs';
import { conflict, forbidden, notFound } from '#core/errors.mjs';
import { isNotFound } from '#core/fs.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';

import {
  CONFIRM_DEFAULTS,
  DEFAULT_DENY,
  FILE_LIMITS,
  MAX_LS_DEPTH,
  MAX_LS_ENTRIES,
} from './constants.mjs';
import {
  deniedBy,
  isInside,
  pathsOf,
  relativeSegments,
  rootProblem,
} from './guard.mjs';

/**
 * @import {
 *   FileEntry,
 *   FileShareOptions,
 *   FilesConfig,
 *   ShareState,
 *   SharedRoot,
 * } from './types.d.ts'
 */

/**
 * Expands a leading `~` to the user's home: roots are written by hand in the
 * node's config.
 *
 * @param {string} path - The configured path
 * @param {string} home - The user's home
 * @returns {string} The absolute path
 */
export const expandHome = (path, home) =>
  path === '~' || path.startsWith('~/') || path.startsWith('~\\')
    ? resolve(home, path.slice(2))
    : resolve(path);

/**
 * A path's real form, or the path itself when it does not exist yet.
 *
 * @param {string} path - The path
 * @returns {Promise<string>} The resolved path
 */
const realOrSelf = async path => {
  try {
    const real = await realpath(path);

    return real;
  } catch {
    return resolve(path);
  }
};

/**
 * The sha256 of a file, read as a stream.
 *
 * @param {string} path - The file
 * @returns {Promise<string>} The hex digest
 */
export const sha256File = async path => {
  const hash = createHash('sha256');

  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }

  return hash.digest('hex');
};

/**
 * The type of an entry, without following a link.
 *
 * @param {import('node:fs').Stats} info - Its lstat
 * @returns {FileEntry['type']} file, dir, link or other
 */
export const typeOf = info => {
  if (info.isSymbolicLink()) {
    return 'link';
  }

  if (info.isDirectory()) {
    return 'dir';
  }

  return info.isFile() ? 'file' : 'other';
};

/**
 * The share's working state: its config with the built-in deny list and
 * limits filled in, the daily budget and the drops it finished.
 *
 * @param {FileShareOptions} options - The share's options
 * @returns {ShareState} The state
 */
export const shareState = options => {
  const platform = options.platform ?? process.platform;
  /** @type {FilesConfig} */
  const config = options.config;

  return {
    options,
    config,
    platform,
    paths: pathsOf(platform),
    clock: options.clock,
    deny: [...DEFAULT_DENY, ...config.deny],
    limits: { ...FILE_LIMITS, ...config.limits },
    budget: { day: -1, bytes: 0 },
    commits: new Map(),
    fetchHolds: new Map(),
    claims: new Set(),
    holding: createKeyedLocks(),
    confirm: { ...CONFIRM_DEFAULTS, ...config.confirm },
  };
};

/**
 * Gives bytes back to today's budget, for a transfer that did not happen
 * after all.
 *
 * @param {ShareState} state - The share
 * @param {number} bytes - The bytes counted before
 * @returns {void}
 */
export const refund = (state, bytes) => {
  const { budget } = state;

  if (budget.day === Math.floor(state.clock.now() / DAY_MS)) {
    budget.bytes = Math.max(0, budget.bytes - bytes);
  }
};

/**
 * Counts bytes against the node's daily budget.
 *
 * @param {ShareState} state - The share
 * @param {number} bytes - The bytes about to move
 * @returns {void}
 * @throws {VespiaryError} E_CONFLICT when the budget is spent
 */
export const spend = (state, bytes) => {
  const { budget } = state;
  const day = Math.floor(state.clock.now() / DAY_MS);

  if (budget.day !== day) {
    budget.day = day;
    budget.bytes = 0;
  }

  if (budget.bytes + bytes > state.limits.maxBytesPerDay) {
    throw conflict("the node's daily transfer budget is spent");
  }

  budget.bytes += bytes;
};

/**
 * The user's home and Vespiary's own paths, resolved.
 *
 * @param {ShareState} state - The share
 * @returns {Promise<{ home: string, protectedPaths: string[] }>} The paths
 */
const ownPaths = async state => {
  const home = await realOrSelf(state.options.home);
  const protectedPaths = [];

  for (const path of state.options.protectedPaths) {
    const real = await realOrSelf(path);

    protectedPaths.push(real);
  }

  return { home, protectedPaths };
};

/**
 * A configured root, resolved and checked.
 *
 * @param {ShareState} state - The share
 * @param {FilesConfig['roots'][number]} root - The configured root
 * @returns {Promise<SharedRoot>} The root, with its problem if any
 */
export const describeRoot = async (state, root) => {
  const maxFileBytes = Math.min(
    root.maxFileBytes ?? state.limits.maxFileBytes,
    state.limits.maxFileBytes
  );
  const base = { name: root.name, mode: root.mode, maxFileBytes };
  let real;

  try {
    real = await realpath(expandHome(root.path, state.options.home));
  } catch {
    return { ...base, real: null, problem: 'the folder does not exist' };
  }

  const info = await stat(real);

  if (!info.isDirectory()) {
    return { ...base, real: null, problem: 'not a folder' };
  }

  const own = await ownPaths(state);
  const problem = rootProblem(real, {
    ...own,
    deny: state.deny,
    platform: state.platform,
  });

  return { ...base, real: problem ? null : real, problem };
};

/**
 * A root by name, usable and in one of the wanted modes.
 *
 * @param {ShareState} state - The share
 * @param {string} name - The root's name
 * @param {ReadonlySet<string> | null} modes - The modes allowed, or any
 * @returns {Promise<SharedRoot & { real: string }>} The root
 */
export const rootFor = async (state, name, modes) => {
  const configured = state.config.roots.find(root => root.name === name);

  if (!configured) {
    throw notFound(`this node shares no root named ${name}`);
  }

  if (modes && !modes.has(configured.mode)) {
    throw forbidden(`root ${name} is ${configured.mode}-only`);
  }

  const root = await describeRoot(state, configured);

  if (!root.real) {
    throw conflict(`root ${name} is unavailable: ${root.problem}`);
  }

  return /** @type {SharedRoot & { real: string }} */ (root);
};

/**
 * Resolves a path inside a root, refusing anything denied or outside it,
 * before and after following links and junctions.
 *
 * @param {ShareState} state - The share
 * @param {SharedRoot & { real: string }} root - The root
 * @param {string} path - The path relative to it
 * @returns {Promise<{ real: string, rel: string }>} The resolved path and
 * the relative one
 */
export const resolveIn = async (state, root, path) => {
  const { paths, platform, deny } = state;
  const segments = relativeSegments(path, platform);
  const pattern = deniedBy(segments, deny, platform);

  if (pattern) {
    throw forbidden(`the path matches the deny pattern ${pattern}`);
  }

  let real;

  try {
    real = await realpath(paths.join(root.real, ...segments));
  } catch (error) {
    if (isNotFound(error)) {
      throw notFound(`${root.name}:${path} does not exist`);
    }

    throw error;
  }

  if (!isInside(root.real, real, platform)) {
    throw forbidden('the path leads outside its root');
  }

  const realSegments = paths.relative(root.real, real).split(paths.sep);
  const linked = deniedBy(realSegments.filter(Boolean), deny, platform);

  if (linked) {
    throw forbidden(`the path matches the deny pattern ${linked}`);
  }

  const own = await ownPaths(state);

  if (own.protectedPaths.some(mine => isInside(mine, real, platform))) {
    throw forbidden("the path leads to Vespiary's own files");
  }

  return { real, rel: segments.join('/') };
};

/**
 * Lists a folder depth first, without following links and hiding denied
 * entries.
 *
 * @param {ShareState} state - The share
 * @param {{ dir: string, rel: string, depth: number, entries: FileEntry[] }}
 * walk - Where to list, its relative path, depth left and the results
 * @returns {Promise<boolean>} False once the entry cap was reached
 */
export const walk = async (state, { dir, rel, depth, entries }) => {
  const names = await readdir(dir);

  names.sort();

  for (const name of names) {
    if (deniedBy([name], state.deny, state.platform)) {
      continue;
    }

    if (entries.length >= MAX_LS_ENTRIES) {
      return false;
    }

    const full = state.paths.join(dir, name);
    const info = await lstat(full).catch(() => null);

    if (!info) {
      continue;
    }

    const path = rel ? `${rel}/${name}` : name;
    const type = typeOf(info);

    entries.push({ path, type, size: info.size, mtime: info.mtimeMs });

    if (type === 'dir' && depth > 1) {
      const more = await walk(state, {
        dir: full,
        rel: path,
        depth: depth - 1,
        entries,
      });

      if (!more) {
        return false;
      }
    }
  }

  return true;
};

/**
 * Bytes already in a root's files, up to the walk's depth and entry cap,
 * for the inbox quota.
 *
 * @param {ShareState} state - The share
 * @param {string} real - The root
 * @returns {Promise<number>} The bytes
 */
export const usedBytes = async (state, real) => {
  /** @type {FileEntry[]} */
  const entries = [];

  await walk(state, { dir: real, rel: '', depth: MAX_LS_DEPTH, entries });

  return entries.reduce(
    (sum, entry) => sum + (entry.type === 'file' ? entry.size : 0),
    0
  );
};
