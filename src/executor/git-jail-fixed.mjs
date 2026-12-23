/**
 * Which folders jobs can change. What a Git command of the daemon sees must not
 * lie in one: a link could take its place.
 */
import { readlink, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { lstatOrNull } from '#core/fs.mjs';

import { chmodIfAllowed } from './files.mjs';

/** @import { Stats } from 'node:fs' */
/** @import { Paths } from '#core/types.d.ts' */
/** @import { JailPlace } from './types.d.ts' */

/**
 * @param {string} dir - A folder
 * @param {string} path - An absolute path
 * @returns {boolean} Whether the path is the folder or in it
 */
export const within = (dir, path) => {
  const below = relative(dir, path);
  return below === '' || (!below.startsWith(`..${sep}`) && below !== '..');
};

/**
 * Refuses a folder that would show the daemon's own files.
 *
 * @param {Paths[]} homes - The homes of the daemons in this process
 * @param {string} path - The folder, without links
 * @returns {string} The same folder
 */
export const outsideHomes = (homes, path) => {
  if (homes.some(({ home }) => within(path, home) || within(home, path))) {
    throw conflict(
      `${path} belongs to Vespiary's own folder: a project cannot use it`
    );
  }
  return path;
};

/**
 * Whether a group of the daemon's user, or everybody, can rename what is in a
 * folder.
 *
 * @param {Stats | null} folder - The folder
 * @returns {boolean} True without the sticky bit
 */
export const changeable = folder =>
  folder !== null &&
  (folder.mode & 0o1000) === 0 &&
  ((folder.mode & 0o002) !== 0 ||
    ((folder.mode & 0o020) !== 0 &&
      (folder.gid === process.getgid?.() ||
        (process.getgroups?.() ?? []).includes(folder.gid))));

/**
 * Refuses a folder of the owner whose place is not fixed.
 *
 * @param {string} path - Without links
 * @returns {Promise<void>}
 */
export const assertStays = async path => {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const info = await lstatOrNull(dir);
    // The mode of a link says nothing.
    if (!info?.isSymbolicLink() && changeable(info)) {
      throw conflict(
        `${dir} can be changed by its group or by others: take that access away, or set its sticky bit (chmod +t)`
      );
    }
    if (dir === dirname(dir)) {
      return;
    }
  }
};

/**
 * Takes write access to a file in the home of the daemon's user, and to the
 * folders it is in, from everybody else. The user's own shell can leave it. The
 * home itself and what is above it stay as they are.
 *
 * @param {string} home - The user's home
 * @param {string} file - A file, there or elsewhere
 * @returns {Promise<void>}
 */
export const takeWrites = async (home, file) => {
  // Written in one way only, so that the walk up arrives at the home.
  const plainHome = resolve(home);
  const plain = resolve(file);
  const realHome = await realpath(plainHome).catch(() => plainHome);
  const real = await realpath(file).catch(() => plain);
  for (const named of new Set([plain, real])) {
    const top = [plainHome, realHome].find(dir => within(dir, named)) ?? named;
    let path = named;
    while (path !== top && path !== dirname(path)) {
      const info = await lstatOrNull(path);
      if (changeable(info)) {
        await chmodIfAllowed(path, mode => mode & ~0o022);
      }
      path = dirname(path);
    }
  }
};

/** More links than Linux follows. */
const LINKS_MAX = 40;

/**
 * The users that jobs of this process run as.
 *
 * @type {Set<number>}
 */
const agents = new Set();

/**
 * @param {number} uid - A user that jobs run as
 * @returns {void}
 */
export const jobsRunAs = uid => {
  // Refused elsewhere: a job as root or as this user is not kept apart.
  if (uid !== 0 && uid !== process.getuid?.()) {
    agents.add(uid);
  }
};

/**
 * Whether jobs made something. As long as nobody said which user they run as,
 * every other user can be that one. In a home nobody else has anything, also no
 * user of a container.
 *
 * @param {number} uid - Whose it is
 * @param {{ owner?: number, inHome?: boolean }} [where] - Who else than root and
 * this user counts, and whether it is in the user's home
 * @returns {boolean} True for something that a command must not follow
 */
const isForeign = (uid, { owner, inHome = false } = {}) => {
  if (uid === 0 || uid === process.getuid?.()) {
    return false;
  }
  return inHome || (agents.size > 0 ? agents.has(uid) : uid !== owner);
};

/** @param {string} path - Any path */
const stepsOf = path =>
  path.split(sep).filter(name => name !== '' && name !== '.');

/**
 * @param {string} place - Where a path ends
 * @param {Stats} info - What is there
 * @returns {{ file: string, info: Stats }} The file
 */
const endOf = (place, info) => {
  if (!info.isFile()) {
    throw conflict(`${place} is not a file`);
  }
  if (changeable(info)) {
    throw conflict(
      `${place} can be changed by its group or by others: take that access away`
    );
  }
  return { file: place, info };
};

/**
 * Follows a path to its file like the kernel. Jobs must not have made a folder
 * or link on the way, or be able to change one.
 *
 * @param {string} path - An absolute path
 * @param {{ owner?: number, home?: string }} [options] - Who else than root and
 * this user counts, and the user's home without links
 * @returns {Promise<{ file: string | null, info?: Stats, foreign?: string }>}
 * The file without links, null for none, and what jobs made on the way
 */
export const fixedFile = async (path, { owner, home } = {}) => {
  let folder = '/';
  let names = stepsOf(path);
  for (let links = 0; links < LINKS_MAX;) {
    const [name, ...rest] = names;
    if (name === '..') {
      folder = dirname(folder);
      names = rest;
      continue;
    }
    const place = join(folder, name ?? '');
    const info = await lstatOrNull(place);
    // Root's `/dev/null` stands for no file.
    if (!info || (info.isCharacterDevice() && info.uid === 0)) {
      return { file: null };
    }
    await assertStays(place);
    const inHome = home !== undefined && within(home, folder);
    if (isForeign(info.uid, { owner, inHome })) {
      return { file: null, foreign: place };
    }
    if (info.isSymbolicLink()) {
      const target = await readlink(place).catch(() => null);
      if (target === null) {
        throw conflict(`${place} changed while it was read: try again`);
      }
      names = [...stepsOf(target), ...rest];
      folder = isAbsolute(target) ? '/' : folder;
      links += 1;
    } else if (rest.length > 0) {
      folder = place;
      names = rest;
    } else {
      return endOf(place, info);
    }
  }
  throw conflict(`${path} has too many links on the way`);
};

/**
 * Closes one of Vespiary's own folders again, which an older release or a hand
 * can have left open.
 *
 * @param {string} dir - `repos`, `worktrees` or a project's folder in one
 * @returns {Promise<boolean>} Whether jobs cannot change it now
 */
const closeAgain = async dir => {
  const info = await lstatOrNull(dir);
  if (!info?.isDirectory()) {
    return false;
  }
  return chmodIfAllowed(dir, mode => mode & ~0o022);
};

/**
 * Checks the way from one of Vespiary's own folders to what a command sees.
 *
 * @param {string} root - `repos` or `worktrees`
 * @param {string} path - What is below it
 * @returns {Promise<void>}
 */
const assertWay = async (root, path) => {
  let dir = root;
  for (const name of relative(root, path).split(sep)) {
    const info = await stat(dir).catch(() => null);
    if (changeable(info)) {
      let closed = false;
      if (dir === root || dirname(dir) === root) {
        closed = await closeAgain(dir);
      }
      if (!closed) {
        throw conflict(
          `${dir} can be changed by its group or by others, so Git cannot work below it`
        );
      }
    }
    dir = join(dir, name);
    // From a time when the folder was open.
    const next = await lstatOrNull(dir);
    if (next?.isSymbolicLink() && isForeign(next.uid)) {
      throw conflict(`${dir} is a link that a job made: remove it`);
    }
  }
};

/**
 * Checks what a command is about to see of the folders that jobs work in. In a
 * folder they can change, they can put a link in the place of any other.
 *
 * @param {Paths[]} homes - The homes
 * @param {JailPlace} place - What the command works on
 * @returns {Promise<void>}
 */
export const assertFixed = async (homes, { tree, common, own, read }) => {
  const shared = homes.flatMap(paths => [paths.reposDir, paths.worktreesDir]);
  for (const path of [tree, common, ...(own ?? []), ...(read ?? [])]) {
    const root = shared.find(dir => path && within(dir, path));
    if (root && path && path !== root) {
      await assertWay(root, path);
    }
  }
};
