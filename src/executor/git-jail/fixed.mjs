/**
 * Which folders jobs can change. What a Git command of the daemon sees must not
 * lie in one: a link could take its place.
 */
import { readlink, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { shellJoin, shellQuote } from '#core/shell.mjs';
import { hasUnseen, quoteData } from '#core/text.mjs';

import { chmodIfAllowed } from '../files.mjs';

/** What Git obeys in a Git folder. Only the daemon and the owner change it. */
export const SETTINGS = ['config', 'hooks', 'info'];

/** @import { Stats } from 'node:fs' */
/** @import { Paths } from '#core/types.d.ts' */
/** @import { JailPlace } from '../types.d.ts' */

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
 * @param {Stats} info - A file or folder
 * @returns {boolean} Whether a group of the daemon's user, or everybody, can
 * write there
 */
const isOpen = ({ mode, gid }) =>
  (mode & 0o002) !== 0 ||
  ((mode & 0o020) !== 0 &&
    (gid === process.getgid?.() ||
      (process.getgroups?.() ?? []).includes(gid)));

/**
 * Whether a group of the daemon's user, or everybody, can rename what is in a
 * folder.
 *
 * @param {Stats | null} folder - The folder
 * @returns {boolean} True without the sticky bit
 */
export const changeable = folder =>
  folder !== null && (folder.mode & 0o1000) === 0 && isOpen(folder);

/**
 * A path in a message for a person, who may put it behind a command. A job can
 * have chosen a name in it.
 *
 * @param {string} path - The path
 * @returns {{ shown: string, plain: boolean }} The path, in quotes if it needs
 * them, and whether every shell takes that for this one path
 */
export const pathForHand = path => {
  // In fish, a backslash also counts between single quotes.
  const plain = !/[`\\]/.test(path) && !hasUnseen(path);
  // Between the quotes of JSON a shell still obeys these.
  const data = quoteData(path).replaceAll(
    /[!$`]/g,
    char => `\\u00${char.charCodeAt(0).toString(16)}`
  );
  return { plain, shown: plain ? shellQuote(path) : data };
};

/**
 * The refusal of an owner's path, with what to run about it: only what can do no
 * harm if a job made what is there. A job can have chosen any name in the path.
 * Quotes keep that in the command, unless it ends the command where the message
 * is shown or acts on a terminal. Then there is none.
 *
 * @param {string} path - The path
 * @param {string} problem - What is wrong with it
 * @param {string[][]} commands - What to run about it
 * @param {(...commands: string[]) => string} advice - The words around them
 * @returns {Error} What to throw
 */
export const refusal = (path, problem, commands, advice) => {
  const names = [path, ...commands.flat()];
  // In fish, a backslash also counts between single quotes.
  if (names.some(name => /[`\\]/.test(name) || hasUnseen(name))) {
    const shown = quoteData(path).replaceAll('`', String.raw`\u0060`);
    return conflict(
      `${shown} ${problem}. A name in it has a backtick, a backslash, a line break or a character that is not seen, so there is no command to copy: while no job runs, the owner has to put this right and look what a job can have changed there. Then retry the job`
    );
  }
  const quoted = commands.map(argv => `\`${shellJoin(argv)}\``);
  return conflict(
    `${shellQuote(path)} ${problem}: ${advice(...quoted)}, then retry the job`
  );
};

/**
 * The refusal of what jobs could change. Closing it does not undo what a job did
 * before, so the owner has to look at what leads to the repository.
 *
 * @param {string} path - The folder or file
 * @param {string[]} modes - The modes that close it, the better one first
 * @param {string[]} [look] - What shows where the repository is
 * @returns {Error} What to throw
 */
const openRefusal = (path, modes, look) =>
  refusal(
    path,
    'can be changed by its group or by others',
    [...modes.map(mode => ['chmod', mode, path]), ...(look ? [look] : [])],
    (...commands) => {
      const shown = look ? commands.pop() : undefined;
      const [close, stick] = commands;
      return [
        `run ${close}`,
        stick ? `, or ${stick} if they have to write there` : '',
        shown
          ? `, and once no job is running look with ${shown} whether that still names your repository, as a job can have changed it`
          : '',
      ].join('');
    }
  );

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

/**
 * @param {string} path - Any path
 * @returns {string[]} The path components used for containment checks.
 */
const stepsOf = path =>
  path.split(sep).filter(name => name !== '' && name !== '.');

/**
 * @param {string} place - Where a path ends
 * @param {Stats} info - What is there
 * @param {{ kind: 'file' | 'folder', look?: string[] }} options - What it has to
 * be, and as for `openRefusal`
 * @returns {{ file: string, info: Stats }} The file or folder
 */
const endOf = (place, info, { kind, look }) => {
  if (kind === 'file' ? !info.isFile() : !info.isDirectory()) {
    throw conflict(`${place} is not a ${kind}`);
  }
  if (isOpen(info)) {
    // Such as /tmp, which has to stay open. The sticky bit keeps the names that
    // are there, but others can add some.
    if (kind === 'folder' && !changeable(info)) {
      throw conflict(`others can put files into ${place}: name a file instead`);
    }
    throw openRefusal(place, ['go-w'], look);
  }
  return { file: place, info };
};

/**
 * Follows a path like the kernel, until jobs could change the next step or made
 * it.
 *
 * @param {string} path - An absolute path
 * @param {{ owner?: number, home?: string }} options - Who else than root and
 * this user counts, and the user's home without links
 * @returns {Promise<{ file: string | null, info?: Stats, foreign?: string, open?: string }>}
 * Where it ends, null for nowhere, what jobs made on the way, and the folder
 * where they could change what is at the end
 */
const follow = async (path, { owner, home }) => {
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
    // The folders above this one were checked on the way here.
    const holder = await lstatOrNull(folder);
    if (changeable(holder)) {
      return { file: place, info, open: folder };
    }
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
      return { file: place, info };
    }
  }
  throw conflict(`${path} has too many links on the way`);
};

/**
 * Follows a path to its file, which jobs must not be able to change.
 *
 * @param {string} path - An absolute path
 * @param {Parameters<typeof follow>[1] & { look?: string[], kind?: 'file' | 'folder' }} [options]
 * - As for `follow`, what shows the owner where the repository is, and whether
 * it leads to a folder
 * @returns {ReturnType<typeof follow>} The file or folder, or what `follow` found
 */
export const fixedFile = async (
  path,
  { look, kind = 'file', ...options } = {}
) => {
  const found = await follow(path, options);
  if (found.open) {
    throw openRefusal(found.open, ['go-w', '+t'], look);
  }
  return found.file && found.info
    ? endOf(found.file, found.info, { kind, look })
    : found;
};

/**
 * @param {string} foreign - What another user made on the way to a repository
 * @returns {Error} What to do about it
 */
export const foreignWay = foreign =>
  refusal(
    foreign,
    'belongs to another user, who could choose the repository there',
    [['ls', '-ld', foreign]],
    look =>
      `see whose it is with ${look}. If a job made it, the owner must remove it while no job runs`
  );

/**
 * Follows the path of an owner's folder, which leads to a repository: jobs must
 * not be able to change it.
 *
 * @param {string} path - An absolute path
 * @returns {Promise<string | null>} The folder without links, or null for none
 */
export const fixedFolder = async path => {
  const there = await stat(path).catch(() => null);
  const found = await follow(path, { owner: there?.uid });
  const { file, info, foreign, open } = found;
  if (open) {
    const look = info?.isSymbolicLink() ? ['ls', '-ld', `${file}`] : undefined;
    throw openRefusal(open, ['go-w', '+t'], look);
  }
  if (foreign) {
    throw foreignWay(foreign);
  }
  return info?.isDirectory() ? file : null;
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
      throw conflict(
        `${dir} is a link that a job made. While no job runs, the owner must remove it`
      );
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
