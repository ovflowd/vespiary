/**
 * Folders of a worktree that an install or a build brings back. Jobs of the
 * agent user can write a worktree, so a folder is taken for one only by its
 * name, what lies beside or in it, and what Git says, and it is deleted without
 * following a link.
 */

import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { MINUTE_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { pinFolder } from '#executor/checkout-files.mjs';
import { HARDENED_GIT } from '#executor/constants.mjs';
import { removeTree } from '#executor/remove-tree.mjs';

/** @import { CommandRunner } from './types.d.ts' */

/** @typedef {{ cwd: string, env: Record<string, string> }} Pinned */
/**
 * @typedef {object} Rule
 * @property {string[]} [beside] - A file of these must lie next to the folder
 * @property {string} [within] - Or this one in it
 * @property {boolean} [mixed] - Such a folder can also hold what nothing
 * brings back
 */

const NODE = ['package.json'];
const PYTHON = ['pyproject.toml', 'setup.py', 'setup.cfg'];
const GRADLE = [
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
];
const BUILDS = [...NODE, ...PYTHON, ...GRADLE, 'CMakeLists.txt', 'meson.build'];

/** @type {ReadonlyMap<string, Rule>} */
const RULES = new Map([
  ['node_modules', { beside: NODE }],
  [
    'target',
    {
      beside: ['Cargo.toml', 'pom.xml', 'build.sbt'],
      within: 'CACHEDIR.TAG',
      mixed: true,
    },
  ],
  ['.venv', { within: 'pyvenv.cfg' }],
  ['venv', { within: 'pyvenv.cfg' }],
  ['dist', { beside: [...NODE, ...PYTHON], mixed: true }],
  ['build', { beside: BUILDS, mixed: true }],
  ['coverage', { beside: [...NODE, ...PYTHON], mixed: true }],
  ['.cache', { beside: NODE, mixed: true }],
  ['.next', { beside: NODE }],
  ['.nuxt', { beside: NODE }],
  ['.svelte-kit', { beside: NODE }],
  ['.turbo', { beside: NODE }],
  ['.parcel-cache', { beside: NODE }],
  ['.angular', { beside: NODE }],
  ['.gradle', { beside: GRADLE }],
  ['__pycache__', {}],
  ['.pytest_cache', {}],
  ['.mypy_cache', {}],
  ['.ruff_cache', {}],
  ['.tox', {}],
]);

/** Files that may be the only copy of something. */
const ONLY_COPY = /^\.env(?:\..*)?$|\.(?:sqlite3?|db)$/i;

/**
 * The folders Git ignores whole whose name says an install or a build made them.
 *
 * @param {CommandRunner} git - Runs git
 * @param {Pinned} pinned - How to run it on the worktree
 * @returns {Promise<string[]>} Their paths in the worktree, outer ones first
 */
export const candidates = async (git, pinned) => {
  const listed = await git(
    [
      ...HARDENED_GIT,
      'ls-files',
      '-z',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
    ],
    pinned
  );
  if (listed.code !== 0) {
    return [];
  }

  return (
    listed.stdout
      .split('\0')
      // A name that is not UTF-8 is not the one on disk.
      .filter(path => path.endsWith('/') && !path.includes('\uFFFD'))
      .map(path => path.slice(0, -1))
      .filter(path => RULES.has(basename(path)))
      .toSorted()
  );
};

/**
 * @param {string} path - A file
 * @returns {Promise<boolean>} Whether it is a regular one
 */
const isFile = async path => {
  const info = await lstatOrNull(path);

  return info?.isFile() ?? false;
};

/**
 * Whether what is beside or in a folder agrees with its name.
 *
 * @param {string} parent - The open folder it is in
 * @param {string} name - Its name
 * @returns {Promise<boolean>} True when it does
 */
const agrees = async (parent, name) => {
  const { beside, within } = /** @type {Rule} */ (RULES.get(name));
  if (!beside && !within) {
    return true;
  }

  const wanted = [
    ...(beside ?? []).map(file => join(parent, file)),
    ...(within ? [join(parent, name, within)] : []),
  ];
  const found = await Promise.all(wanted.map(isFile));

  return found.includes(true);
};

/**
 * Whether Git ignores a folder itself, and neither the index nor HEAD has a
 * file in it.
 *
 * @param {CommandRunner} git - Runs git
 * @param {Pinned} pinned - How to run it on the worktree
 * @param {string} path - The folder in the worktree
 * @returns {Promise<boolean>} False also when Git cannot tell
 */
const onlyIgnored = async (git, pinned, path) => {
  const ignored = await git(
    [...HARDENED_GIT, 'check-ignore', '-q', '--', path],
    pinned
  );
  if (ignored.code !== 0) {
    return false;
  }

  const indexed = await git(
    [...HARDENED_GIT, '--literal-pathspecs', 'ls-files', '-z', '--', path],
    pinned
  );
  const committed = await git(
    [...HARDENED_GIT, 'ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', path],
    pinned
  );

  return [indexed, committed].every(
    ({ code, stdout }) => code === 0 && stdout === ''
  );
};

/**
 * @param {string} path - A folder, without links
 * @returns {Promise<boolean>} Whether something is mounted on or in it, as far
 * as Linux tells
 */
const hasMount = async path => {
  const table = await readFile('/proc/self/mountinfo', 'utf8').catch(() => '');

  return table.split('\n').some(line => {
    const point = line
      .split(' ')[4]
      ?.replaceAll(/\\([0-7]{3})/g, (_, octal) =>
        String.fromCharCode(Number.parseInt(octal, 8))
      );

    return point === path || point?.startsWith(`${path}/`);
  });
};

/**
 * @param {string} path - Where Git looks for a part of a repository
 * @param {'isFile' | 'isDirectory'} type - What it expects there
 * @returns {Promise<boolean>} Whether that is there. A link counts wherever it
 * leads: Git would follow it, and keeping too much is the safe side.
 */
const isMarker = async (path, type) => {
  const info = await lstatOrNull(path);

  return info !== null && (info.isSymbolicLink() || info[type]());
};

/**
 * Whether a folder is a bare Git repository: a `HEAD` with its objects and
 * refs, or with a `commondir` that says they are elsewhere.
 *
 * @param {string} folder - The folder
 * @param {string[]} names - What is in it
 * @returns {Promise<boolean>} True when it is one
 */
const isBareRepository = async (folder, names) => {
  if (!names.includes('HEAD')) {
    return false;
  }

  const head = await isMarker(join(folder, 'HEAD'), 'isFile');
  if (!head) {
    return false;
  }

  const shares = await isMarker(join(folder, 'commondir'), 'isFile');
  if (shares) {
    return true;
  }

  const objects = await isMarker(join(folder, 'objects'), 'isDirectory');
  const refs = await isMarker(join(folder, 'refs'), 'isDirectory');

  return objects && refs;
};

/**
 * Looks at everything in a folder, without following a link.
 *
 * @param {string} top - The folder, through the open one it is in
 * @param {Rule} rule - What its name allows
 * @returns {Promise<{ reason: string } | { reason: null, bytes: number, files: number, stamp: { dev: number, ino: number } }>}
 * Why it stays, else what is in it and which folder it is
 */
const inspect = async (top, { mixed }) => {
  const root = await lstat(top);
  if (!root.isDirectory()) {
    return { reason: 'it is not a folder' };
  }

  let bytes = 0;
  let files = 0;
  const folders = [top];
  for (let at = folders.pop(); at !== undefined; at = folders.pop()) {
    const names = await readdir(at);
    const bare = await isBareRepository(at, names);
    if (bare || names.includes('.git')) {
      return { reason: 'it holds a Git repository' };
    }
    for (const name of names) {
      if (mixed && ONLY_COPY.test(name)) {
        return { reason: `it holds ${name}, which may be the only copy` };
      }
      const path = join(at, name);
      const info = await lstat(path);
      if (info.dev !== root.dev) {
        return { reason: 'another file system is mounted in it' };
      }
      if (info.isDirectory()) {
        folders.push(path);
      } else {
        bytes += info.size;
        files += 1;
      }
    }
  }

  const stamp = { dev: root.dev, ino: root.ino };

  return { reason: null, bytes, files, stamp };
};

/**
 * Whether a candidate may go.
 *
 * @param {CommandRunner} git - Runs git
 * @param {Pinned} pinned - How to run it on the worktree
 * @param {string} path - The folder in the worktree
 * @returns {Promise<{ reason: string } | { reason: null, bytes: number, stamp: { dev: number, ino: number } } | null>}
 * Why it stays, else what is in it, or null when it is gone, holds no file or
 * is not what its name says
 */
export const examine = async (git, pinned, path) => {
  await using stack = new AsyncDisposableStack();
  const parent = await pinFolder(stack, pinned.cwd, dirname(path));
  const name = basename(path);
  const there = await lstatOrNull(join(parent, name));
  if (!there?.isDirectory()) {
    return null;
  }

  const named = await agrees(parent, name);
  if (!named) {
    return null;
  }

  const unused = await onlyIgnored(git, pinned, path);
  if (!unused) {
    return null;
  }

  const real = await realpath(join(parent, name));
  const mounted = await hasMount(real);
  if (mounted) {
    return { reason: 'something is mounted in it' };
  }

  const found = await inspect(
    join(parent, name),
    /** @type {Rule} */ (RULES.get(name))
  );

  // An empty folder has nothing to free.
  return found.reason === null && !found.files ? null : found;
};

/**
 * @param {string} folder - An open folder
 * @param {{ dev: number, ino: number }} stamp - Which one is expected
 * @returns {Promise<boolean>} Whether it is that one
 */
const isSame = async (folder, { dev, ino }) => {
  const info = await stat(folder);

  return info.dev === dev && info.ino === ino;
};

/**
 * Deletes a folder that was examined, if it is still the same one.
 *
 * @param {{ dir: string, path: string }} folder - The worktree and the folder
 * in it
 * @param {{ dev: number, ino: number }} stamp - Which folder it was
 * @returns {Promise<void>}
 * @throws {VespiaryError} E_CONFLICT when something is left
 */
export const removeFolder = async ({ dir, path }, stamp) => {
  await using stack = new AsyncDisposableStack();
  const parent = await pinFolder(stack, dir, dirname(path));
  let same = false;
  try {
    // With `/./` the folder it is in is opened through the open one, not as a
    // link to it.
    await removeTree(`${parent}/./${basename(path)}`, {
      timeoutMs: 15 * MINUTE_MS,
      /**
       * @param {string} open - The folder as it is open
       * @returns {Promise<boolean>} Whether it may be emptied
       */
      mayGo: async open => {
        same = await isSame(open, stamp);

        return same;
      },
    });
  } catch (error) {
    throw conflict(
      // Its own words name the folder by a descriptor of this process.
      `could not delete all of it: ${/** @type {Error} */ (error).message.replace(/^.*?: /, '')}`,
      undefined,
      error
    );
  }

  if (!same) {
    throw conflict('it changed while it was looked at');
  }
};
