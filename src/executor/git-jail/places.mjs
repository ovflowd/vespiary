/** @import {Stats} from 'node:fs' */
/**
 * What a Git command of the daemon works on, told by where it runs and what the
 * daemon pinned for it, never by a file in a folder that jobs can write.
 */
import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

import { conflict, VespiaryError } from '#core/errors.mjs';
import { isNotFound, pathExists } from '#core/file-entry.mjs';
import { lstatOrNull, readTextFile } from '#core/fs.mjs';
import { GIT_DIR as OWN_FILES } from '#git/constants.mjs';

import { keepList } from '../checkout-list.mjs';
import { OWN_GIT } from '../constants.mjs';
import { chmodNoFollow } from '../files.mjs';
import {
  changeable,
  fixedFolder,
  outsideHomes,
  SETTINGS,
  within,
} from './fixed.mjs';
import { toBranch } from './head.mjs';
import { copyGitFile } from './settings.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { GitOptions, JailPlace } from '../types.d.ts' */

/** Commands of a snapshot repository that read or change its files. */
const WITH_FILES = new Set(['init', 'add', 'status', 'commit']);

/**
 * The folder right below `dir` that holds a path.
 *
 * @param {string} dir - A folder
 * @param {string | undefined} path - An absolute path
 * @param {number} [depth] - How many levels below
 * @returns {string | null} The folder, or null for a path elsewhere
 */
const below = (dir, path, depth = 1) => {
  if (!path || path === dir || !within(dir, path)) {
    return null;
  }
  const names = relative(dir, path).split(sep);
  return names.length < depth ? null : join(dir, ...names.slice(0, depth));
};

/**
 * Makes a folder that the group can read but not change, if it is missing.
 *
 * @param {string} path - The folder
 * @returns {Promise<void>}
 */
const makeClosed = async path => {
  try {
    await mkdir(path, { mode: 0o750 });
    // The umask can take bits off that mode.
    await chmodNoFollow(path, 0o750);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') {
      throw error;
    }
  }
};

/** The repository is not there, as before the first job of a project. */
export class NoRepositoryError extends VespiaryError {
  /** @param {string} dir - Where it would be */
  constructor(dir) {
    super('E_NOT_FOUND', `not a git repository: '${dir}'`);
  }
}

/**
 * Checks the settings of a repository before the jail shows them read-only. A
 * missing folder is made. A clone of the
 * daemon from before jobs had their own user gets the sticky bit.
 *
 * @param {Paths[]} homes - The homes
 * @param {string} common - The shared Git folder
 * @returns {Promise<void>}
 */
const checkSettings = async (homes, common) => {
  const folder = await stat(common).catch(error => {
    throw isNotFound(error) ? new NoRepositoryError(common) : error;
  });
  if (changeable(folder)) {
    let closed = homes.some(({ reposDir }) => within(reposDir, common));
    if (closed) {
      closed = await chmodNoFollow(common, (folder.mode & 0o7777) | 0o1000);
    }
    if (!closed) {
      throw conflict(
        `${common} can be changed by its group or by others: set its sticky bit (chmod +t)`
      );
    }
  }
  for (const name of SETTINGS) {
    const path = join(common, name);
    if (name !== 'config') {
      await makeClosed(path);
    }
    const info = await lstatOrNull(path);
    const right = name === 'config' ? info?.isFile() : info?.isDirectory();
    const owners = [0, process.getuid?.(), folder.uid];
    if (!right || !owners.includes(info?.uid)) {
      throw conflict(
        `${path} has to be a ${name === 'config' ? 'file' : 'folder'} of the repository's owner, not a link`
      );
    }
  }
};

/** What the `commondir` of a Git folder that is its own says. */
const ITSELF = '.\n';

/** How often a job can put its own back before Git does not start. */
const TRIES = 5;

/**
 * Whether only this user can have written a file, and it says what it should.
 *
 * @param {string} path - The `commondir`
 * @param {Stats} info - What is there
 * @returns {Promise<boolean>} True for the daemon's own
 */
const isOwnCommondir = async (path, info) => {
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    info.nlink !== 1 ||
    (info.mode & 0o022) !== 0
  ) {
    return false;
  }
  const text = await readTextFile(path, { maxBytes: 8 });
  return text === ITSELF;
};

/**
 * Puts a file of the daemon in the place of a `commondir` in a shared Git
 * folder. Git never makes one there. The folder's sticky bit keeps it.
 *
 * @param {string} common - The shared Git folder
 * @returns {Promise<void>}
 */
const keepCommondir = async common => {
  const path = join(common, 'commondir');
  for (let tries = 0; tries < TRIES; tries += 1) {
    const planted = await lstatOrNull(path);
    if (!planted) {
      return;
    }
    const own = await isOwnCommondir(path, planted);
    if (own) {
      return;
    }
    try {
      if (planted.isDirectory()) {
        await rename(path, `${path}-${randomUUID()}`);
      } else {
        await rm(path, { force: true });
      }
      await writeFile(path, ITSELF, { flag: 'wx', mode: 0o444 });
    } catch (error) {
      if (!['EEXIST', 'ENOENT'].includes(/** @type {any} */ (error).code)) {
        throw conflict(
          `${path} makes Git use another folder. Git never puts it there. While no job runs, the owner must remove it, after a look (${OWN_GIT})`
        );
      }
    }
  }
  throw conflict(`${path} comes back when it is removed`);
};

/**
 * Makes a repository that jobs share ready to be shown in the jail.
 *
 * @param {Paths[]} homes - The homes, the command's own first
 * @param {JailPlace} place - What the command works on
 * @returns {Promise<void>}
 */
export const guardShared = async (homes, place) => {
  const { common, settings } = place;
  // A command that only reads one settings file opens no repository.
  if (!common || settings) {
    return;
  }
  await checkSettings(homes, common);
  // After the sticky bit is sure, which keeps the file.
  await keepCommondir(common);
};

/**
 * Checks the Git folder of a repository. One of Vespiary's own is where the
 * daemon made it. An owner's can be a link, which must not lead to the daemon's
 * files.
 *
 * @param {Paths[]} homes - The homes
 * @param {string} common - The shared Git folder
 * @returns {Promise<string>} The same folder
 */
const checkCommon = async (homes, common) => {
  if (homes.some(paths => below(paths.reposDir, common, 2) === common)) {
    return common;
  }
  if (homes.some(paths => within(paths.reposDir, common))) {
    // The config is edited as a copy in a new folder beside it, also in a clone
    // that is still being made. The owner and the mode count, not the name.
    const clone = dirname(common);
    const closed = await isClosed(common);
    const made = await isClosed(clone);
    const known = homes.some(({ reposDir }) =>
      [2, 3].includes(relative(reposDir, clone).split(sep).length)
    );
    if (!known || !(closed || made)) {
      throw conflict(`${common} is not a folder of the daemon`);
    }
    return common;
  }
  const target = await fixedFolder(common);
  const info = await lstatOrNull(common);
  const folder = await stat(dirname(common)).catch(() => null);
  const owners = [0, process.getuid?.(), folder?.uid];
  if (!target || (info?.isSymbolicLink() && !owners.includes(info.uid))) {
    throw conflict(`${common} is not a Git folder`);
  }
  // The user's home can hold a project, but no link may lead there.
  if (target !== common) {
    outsideHomes(homes, target);
  }
  return common;
};

/**
 * The repository an owner's folder is in, as Git finds it: the first `.git` on
 * the way up. In a linked worktree it is a file that names a folder below the
 * shared Git folder.
 *
 * @param {Paths[]} homes - The homes
 * @param {string} folder - A folder without links
 * @returns {Promise<{ common: string, gitDir: string, link?: JailPlace['link'] } | null>}
 * The shared Git folder, the folder's own and the `.git` file, or null outside a
 * repository
 */
export const ownersRepository = async (homes, folder) => {
  for (let top = folder; ; top = dirname(top)) {
    const git = join(top, '.git');
    const info = await lstatOrNull(git);
    // Sandbox mount placeholders can leave an empty .git directory above
    // an unrelated working directory. Git does not treat it as a repository.
    if (info?.isDirectory()) {
      const files = await readdir(git);
      if (!files.length) {
        if (top === dirname(top)) {
          return null;
        }
        continue;
      }
    }
    if (info && !info.isFile()) {
      const common = await checkCommon(homes, git);
      return { common, gitDir: git };
    }
    if (info?.isFile()) {
      const copies = join(homes[0].home, OWN_FILES);
      const { copy, named } = await copyGitFile(git, copies);
      const gitDir = outsideHomes(homes, named);
      const common = /^(.+)\/worktrees\/[^/]+$/.exec(gitDir)?.[1] ?? gitDir;
      await checkCommon(homes, common);
      return { common, gitDir, link: { copy, file: git } };
    }
    if (top === dirname(top)) {
      return null;
    }
  }
};

/**
 * The place of a command whose Git folders the daemon pinned.
 *
 * @param {Paths[]} homes - The homes
 * @param {string} command - The git command
 * @param {string[]} args - Its arguments
 * @param {GitOptions} options - The command's options
 * @returns {Promise<JailPlace | null>} The place, or null for another command
 */
const pinnedPlace = async (homes, command, args, { cwd, env }) => {
  const { GIT_COMMON_DIR, GIT_OBJECT_DIRECTORY, GIT_DIR } = env;
  if (GIT_COMMON_DIR) {
    const common = await checkCommon(homes, GIT_COMMON_DIR);
    // What only reads HEAD names no branch.
    const [name, branch] = args;
    if (command === 'symbolic-ref' && name === 'HEAD' && branch) {
      await keepList(common);
      return toBranch(
        { common, gitDir: GIT_DIR, tree: env.GIT_WORK_TREE },
        branch
      );
    }
    return { common, tree: env.GIT_WORK_TREE, cwd: cwd ?? common };
  }
  if (GIT_OBJECT_DIRECTORY && GIT_DIR) {
    const common = await checkCommon(homes, dirname(GIT_OBJECT_DIRECTORY));
    return { common, own: [GIT_DIR], cwd: GIT_DIR };
  }
  return null;
};

/**
 * Whether a path is a folder that no other user can enter.
 *
 * @param {string} path - The folder
 * @returns {Promise<boolean>} True for a folder of this user without group or
 * other bits
 */
const isClosed = async path => {
  const info = await lstat(path).catch(() => null);
  return (
    info !== null &&
    info.isDirectory() &&
    info.uid === process.getuid?.() &&
    (info.mode & 0o077) === 0
  );
};

/**
 * The place of a command in one of Vespiary's own folders.
 *
 * @param {Paths[]} homes - The homes
 * @param {string} command - The git command
 * @param {string} cwd - Where it runs
 * @returns {Promise<JailPlace | null | undefined>} The place, null for a folder
 * no job can enter, undefined for one that is not Vespiary's
 */
const ownPlace = async (homes, command, cwd) => {
  const closed = await isClosed(cwd);
  // A private repository can borrow the objects of one that jobs write to.
  let borrowed = null;
  if (closed) {
    borrowed = await readTextFile(join(cwd, 'objects/info/alternates'));
  }
  if (borrowed !== null) {
    const common = await checkCommon(homes, dirname(borrowed.trim()));
    return { own: [cwd], read: [common], cwd };
  }

  for (const paths of homes) {
    const repo = below(paths.reposDir, cwd);
    if (repo) {
      const common = join(repo, '.git');
      const made = await pathExists(common);
      const tree = WITH_FILES.has(command) ? repo : undefined;
      return made
        ? {
            common,
            tree,
            cwd,
            env: {
              GIT_DIR: common,
              GIT_COMMON_DIR: common,
              GIT_WORK_TREE: repo,
            },
          }
        : { own: [repo], cwd };
    }
    if (within(paths.worktreesDir, cwd)) {
      throw new Error('Git was started in a checkout without its Git folder');
    }
    if (within(paths.home, cwd)) {
      const project = await pathExists(join(cwd, '.git'));
      return closed && !project ? null : undefined;
    }
  }
  const bare = await pathExists(join(cwd, 'HEAD'));
  return closed && (bare || command === 'init') ? null : undefined;
};

/**
 * Folders named by the command itself.
 *
 * @param {Paths[]} homes - The homes
 * @param {string} command - The git command
 * @param {string[]} args - Its arguments
 * @returns {Pick<JailPlace, 'own' | 'read'>} A new checkout to fill, or the
 * files to hash
 */
const namedFolders = (homes, command, args) => {
  if (command === 'worktree' && args.includes('add')) {
    const checkout = args.find(arg =>
      homes.some(paths => below(paths.worktreesDir, arg, 2) === arg)
    );
    return checkout ? { own: [checkout] } : {};
  }
  return command === 'hash-object' && args.includes('--')
    ? {
        read: [
          ...new Set(
            args.slice(args.indexOf('--') + 1).map(file => dirname(file))
          ),
        ],
      }
    : {};
};

/**
 * Finds the repository of a command.
 *
 * @param {Paths[]} homes - The homes
 * @param {string} command - The git command
 * @param {string[]} args - Its arguments
 * @param {GitOptions} options - Where it runs, with what
 * @returns {Promise<JailPlace | null>} The place, or null when no job can write
 * to anything it uses
 */
const findPlace = async (homes, command, args, options) => {
  const file = args.indexOf('-f');
  if (command === 'config' && isAbsolute(args[file + 1] ?? '')) {
    const common = await checkCommon(homes, dirname(args[file + 1]));
    // In the folder itself, git would look for the checkout of `core.worktree`.
    return { common, settings: true, cwd: '/tmp' };
  }
  if (command === 'clone') {
    const target = /** @type {string} */ (args.at(-1));
    // The folder of a project, or a new one in it that is moved when complete.
    const depth = /^clone-\w{6}$/.test(basename(target)) ? 2 : 1;
    return homes.some(paths => below(paths.reposDir, target, depth) === target)
      ? { own: [target], cwd: target }
      : null;
  }

  const pinned = await pinnedPlace(homes, command, args, options);
  if (pinned) {
    return pinned;
  }
  const { cwd } = options;
  if (!cwd) {
    return null;
  }
  const own = await ownPlace(homes, command, cwd);
  if (own !== undefined) {
    return own;
  }
  const folder = await realpath(cwd).catch(() => cwd);
  const repository = await ownersRepository(homes, folder);
  if (!repository) {
    return null;
  }
  // Also what lies between the repository's top and this folder.
  await fixedFolder(cwd);
  return {
    ...repository,
    cwd: folder,
    env: { GIT_COMMON_DIR: repository.common },
  };
};

/**
 * Works out what a command sees in the jail.
 *
 * @param {Paths[]} homes - The homes of the daemons whose jobs have a user of
 * their own
 * @param {string} command - The git command
 * @param {string[]} args - Its arguments
 * @param {GitOptions} options - Where it runs, with what
 * @returns {Promise<JailPlace | null>} The place, or null when no job can write
 * to anything the command uses
 */
export const placeOf = async (homes, command, args, options) => {
  const place = await findPlace(homes, command, args, options);
  if (!place) {
    return null;
  }
  const { own = [], read = [] } = namedFolders(homes, command, args);
  return {
    ...place,
    own: [...(place.own ?? []), ...own],
    read: [...(place.read ?? []), ...read],
    noCheckouts: command === 'maintenance',
    list: options.list,
    // A commit takes everything from the index, so it gets no files.
    closedTree: command === 'commit',
    settings: place.settings || (command === 'remote' && args[0] === 'set-url'),
  };
};

/**
 * Whether a command names a folder that jobs can write to, or objects of another
 * repository in a variable. Those belong into `objects/info/alternates`, where
 * `ownPlace` finds them.
 *
 * @param {Paths[]} homes - The homes
 * @param {string[]} args - All its arguments
 * @param {GitOptions} options - Where it runs, with what
 * @returns {boolean} True when it must not run outside the jail
 */
export const touchesJobs = (homes, args, { cwd, env }) => {
  if (env.GIT_ALTERNATE_OBJECT_DIRECTORIES) {
    return true;
  }
  const named = [
    ...args.flatMap(arg => arg.split('=').slice(-1)),
    cwd ?? '',
    env.GIT_DIR ?? '',
    env.GIT_WORK_TREE ?? '',
    env.GIT_OBJECT_DIRECTORY ?? '',
  ].filter(value => value.startsWith('/'));
  return named.some(path =>
    homes.some(
      paths => within(paths.reposDir, path) || within(paths.worktreesDir, path)
    )
  );
};
