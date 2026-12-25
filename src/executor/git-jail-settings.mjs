/**
 * What a Git command in the jail needs of the files of the daemon's user and of
 * the owner's repository, which the jail does not show.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { conflict } from '#core/errors.mjs';
import {
  lstatOrNull,
  openNoFollow,
  readTextFile,
  writeFileAtomic,
} from '#core/fs.mjs';
import { commandFailure, runCommand } from '#core/process.mjs';

import { COMMAND_PROBE_TIMEOUT_MS, GIT_AUTH_ENV } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';
import { fixedFile, refusal, takeWrites, within } from './git-jail-fixed.mjs';
import {
  NEEDED,
  outside,
  parseSettings,
  userSettings,
} from './git-jail-user.mjs';

/** @import { GitConfigPair, GitFolders } from './types.d.ts' */

/** Settings that name a file, and its name in the user's folder for Git. */
const NAMED_FILES = Object.freeze({
  'core.excludesfile': 'ignore',
  'core.attributesfile': 'attributes',
});

/** The name of a file that jobs may see, unlike others of the user. */
const PATTERNS = /ignore|exclude|attributes/i;

/**
 * Reads the settings of the owner's repository with the files they include,
 * which the jail does not show.
 *
 * @param {string} common - The shared Git folder
 * @param {Record<string, string>} env - The daemon's environment for git
 * @returns {Promise<{ uid: number, pairs: GitConfigPair[] }>} Whose it is, and
 * keys and values in order
 */
const repositorySettings = async (common, env) => {
  const config = join(common, 'config');
  const { uid } = await stat(config);
  const listed = await runCommand(
    'git',
    ['config', '-f', config, '--includes', '--null', '--show-origin', '--list'],
    { cwd: '/', env: outside(env), timeoutMs: COMMAND_PROBE_TIMEOUT_MS }
  );
  if (listed.code !== 0) {
    throw conflict(`could not read ${config}: ${commandFailure(listed)}`);
  }
  const fields = listed.stdout.split('\0').slice(0, -1);
  const origins = new Set(
    fields
      .filter((_field, i) => i % 2 === 0)
      .map(field => field.replace(/^file:/, ''))
  );
  // The jail's own checks cover the config itself.
  origins.delete(config);
  for (const file of origins) {
    const { foreign } = await fixedFile(file, { owner: uid });
    if (foreign) {
      throw conflict(
        `${foreign}, on the way of an include in ${config}, belongs to another user`
      );
    }
  }
  const pairs = parseSettings(
    fields.filter((_field, i) => i % 2 === 1).join('\0')
  );
  if (pairs.some(([key]) => key.startsWith('includeif.'))) {
    throw conflict(
      `${config} has an includeIf, which Git's sandbox cannot follow: use include, or write the settings into the file`
    );
  }
  return { uid, pairs };
};

/**
 * Makes a command stop with a message if a filter of the user does not work. The
 * jail does not show programs outside `/usr`, and Git goes on without a filter
 * that fails, so files would be committed unfiltered.
 *
 * @param {GitConfigPair[]} settings - Keys and values, in order
 * @returns {GitConfigPair[]} What to add
 */
const strictFilters = settings => {
  /** @type {Map<string, Record<string, string>>} */
  const filters = new Map();
  for (const [key, value] of settings) {
    const [, name, what] = /^filter\.(.+)\.([^.]+)$/s.exec(key) ?? [];
    if (name !== undefined) {
      filters.set(name, { ...filters.get(name), [what]: value });
    }
  }
  /** @type {GitConfigPair[]} */
  const more = [];
  for (const [name, { required, process, clean, smudge }] of filters) {
    if (required === undefined && (process || clean || smudge)) {
      more.push([`filter.${name}.required`, 'true']);
      // Git takes a missing half of a required filter for a failure.
      for (const [half, value] of Object.entries({ clean, smudge })) {
        if (!process && !value) {
          more.push([`filter.${name}.${half}`, 'cat']);
        }
      }
    }
  }
  return more;
};

const MIB = 1024 * 1024;

/** Longer ones are no lists of patterns. */
const PATTERNS_MAX = MIB;

/**
 * @param {string} copy - Where the copy of a file is, or something else
 * @param {Buffer} text - What the file says
 * @returns {Promise<boolean>} Whether it is this user's own and says the same
 */
const isIntact = async (copy, text) => {
  const info = await lstatOrNull(copy);
  if (
    !info?.isFile() ||
    info.uid !== process.getuid?.() ||
    info.nlink !== 1 ||
    info.size !== text.length
  ) {
    return false;
  }
  const there = await readFile(copy);
  return there.equals(text);
};

/**
 * Reads a file that was checked, and not another one that took its place
 * meanwhile.
 *
 * @param {string} file - The file, without links
 * @param {import('node:fs').Stats} info - What was checked
 * @param {number} max - Its largest size
 * @returns {Promise<Buffer>} What it says
 */
export const readChecked = async (file, info, max) => {
  await using stack = new AsyncDisposableStack();
  const opened = await openNoFollow(file, 'file');
  if (!opened) {
    throw conflict(`${file} changed while it was read: try again`);
  }
  const handle = stack.use(opened.handle);
  const now = await handle.stat();
  if (now.ino !== info.ino || now.dev !== info.dev) {
    throw conflict(`${file} changed while it was read: try again`);
  }
  if (now.size > max) {
    throw conflict(`${file} is larger than ${max / MIB} MiB`);
  }
  // One more than there should be. A file system can also give less at a time.
  const buffer = Buffer.alloc(now.size + 1);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
  if (bytesRead !== now.size) {
    throw conflict(`${file} changed while it was read: try again`);
  }
  return buffer.subarray(0, bytesRead);
};

/**
 * Keeps a copy for the jail, which gets no file of the user itself.
 *
 * @param {Buffer} text - What it says
 * @param {string} folder - A folder of the daemon, which is closed here
 * @param {string} name - Its name there
 * @returns {Promise<string>} The copy
 */
export const keepCopy = async (text, folder, name) => {
  const copy = join(folder, name);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmodNoFollow(folder, 0o700);
  const intact = await isIntact(copy, text);
  if (!intact) {
    await writeFileAtomic(copy, text, { mode: 0o600 });
  }
  return copy;
};

/**
 * Copies a file that was checked. The jail gets the copy, so nobody can put
 * another file in its place meanwhile.
 *
 * @param {string} file - The file, without links
 * @param {import('node:fs').Stats} info - What was checked
 * @param {string} folder - A closed folder of the daemon
 * @returns {Promise<string>} The copy
 */
export const copyChecked = async (file, info, folder) => {
  const text = await readChecked(file, info, PATTERNS_MAX);
  const name = createHash('sha256').update(text).digest('hex');
  return keepCopy(text, folder, `patterns-${name}`);
};

/**
 * Copies the `.git` file of an owner's folder, which names a Git folder
 * elsewhere. Whoever can change it chooses the repository, so jobs must not.
 *
 * @param {string} file - The file, on a way without links
 * @param {string} copies - A closed folder of the daemon
 * @returns {Promise<{ copy: string, named: string }>} The copy, and the folder
 */
export const copyGitFile = async (file, copies) => {
  const folder = dirname(file);
  const { uid: owner } = await stat(folder);
  const { info, foreign } = await fixedFile(file, { owner, link: file });
  if (foreign) {
    throw refusal(
      foreign,
      'belongs to another user, who could choose the repository there',
      [['ls', '-ld', foreign]],
      look =>
        `see whose it is with ${look}. If a job made it, the owner must remove it while no job runs`
    );
  }
  if (!info) {
    throw conflict(`${file} changed while it was read: try again`);
  }
  const copy = await copyChecked(file, info, copies);
  const text = await readTextFile(copy);
  const path = /^gitdir: (.+?)\n*$/.exec(text ?? '')?.[1];
  if (!path) {
    throw conflict(`${file} does not name a Git folder`);
  }
  const named = resolve(folder, path);
  // Git asks this as well, but takes the copy for a file of this user.
  const there = await lstatOrNull(named);
  const owners = [0, process.getuid?.(), there?.uid ?? info.uid];
  if (!owners.includes(info.uid)) {
    // A job can have made that folder, so nothing is given to its owner.
    throw refusal(
      file,
      'names a Git folder of another user',
      [['ls', '-ld', named]],
      look => `see whose it is with ${look}, as both have to be the owner's`
    );
  }
  return { copy, named };
};

/**
 * The file that a setting of the user or of the owner's repository names. Git
 * never goes on without a file that is there: it says what to leave out.
 *
 * @param {string} key - The setting
 * @param {string} path - The file it names, or the usual one
 * @param {{ home: string, copies: string, uid?: number }} options - The user's
 * home, the folder for copies, and whose the repository with the setting is
 * @returns {Promise<string | null>} A copy of the file. Null for none, and for
 * one that jobs left in the home, which the alert about the home names
 */
const patternsFile = async (key, path, { home, copies, uid }) => {
  await takeWrites(home, path);
  const top = await realpath(home).catch(() => home);
  const found = await fixedFile(path, { owner: uid, home: top });
  const { file, info, foreign } = found;
  if (foreign && !within(top, foreign)) {
    throw conflict(`${foreign}, on the way of ${key}, belongs to another user`);
  }
  if (!file || !info) {
    return null;
  }
  if (!PATTERNS.test(basename(file))) {
    throw conflict(
      `${file}, which ${key} names, needs "ignore", "exclude" or "attributes" in its name`
    );
  }
  // Another name of a file that not everybody may read could be any file.
  if (info.nlink > 1 && (info.mode & 0o004) === 0) {
    throw conflict(
      `${file}, which ${key} names, has a second name (hard link): put a copy in its place`
    );
  }
  return copyChecked(file, info, copies);
};

/** What Git reads in another way than it is written, wherever Git runs. */
const SHORT_NAME = /^(?:~|%\(prefix\)\/|:\(optional\)(?:~|%\(prefix\)\/|\/))/;

/**
 * Lets Git read the name of a file, as it stands in a setting. No settings and
 * no repository take part, only the value. A name without a full path stays as it
 * is, with `:(optional)` too: Git looks for it where it runs, in the checkout.
 *
 * @param {string} value - A path as Git's settings have it
 * @param {Record<string, string>} env - The daemon's environment for git
 * @returns {Promise<string | null>} The same without `~`, `~user`, `%(prefix)`
 * or `:(optional)` in front. Null for an optional file that is not there, with
 * which Git takes the setting as not set
 */
export const expanded = async (value, env) => {
  if (!SHORT_NAME.test(value)) {
    return value;
  }
  const key = 'vespiary.path';
  const args = ['-c', `${key}=${value}`, 'config', '--type=path', '--get', key];
  const result = await runCommand('git', args, {
    cwd: '/',
    env: {
      PATH: env.PATH,
      HOME: env.HOME,
      GIT_DIR: '/dev/null',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
    timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
  });
  if (result.code === 1) {
    return null;
  }
  if (result.code !== 0) {
    throw conflict(`could not read ${value}: ${commandFailure(result)}`);
  }
  return result.stdout.replace(/\n$/, '');
};

/**
 * What decides about the files of a commit: the settings of the user and of the
 * owner's repository, and the ignore and attributes files that they name.
 *
 * @param {Record<string, string>} env - The daemon's environment for git
 * @param {string} copies - A closed folder for the copies of these files
 * @param {{ at?: GitFolders, common?: string }} [repository] - The Git folders
 * the command works on, and the shared one of a repository that is not
 * Vespiary's own
 * @returns {Promise<{ pairs: GitConfigPair[], read: string[] }>} Keys and values
 * in order, and the files
 */
export const fileSettings = async (env, copies, { at, common } = {}) => {
  const pairs = await userSettings(env, 'files', at);
  const theirs = {
    uid: /** @type {number | undefined} */ (undefined),
    own: /** @type {GitConfigPair[]} */ ([]),
  };
  if (common) {
    const { uid, pairs: all } = await repositorySettings(common, env);
    theirs.uid = uid;
    theirs.own = all.filter(([key]) => NEEDED.files.test(key));
  }
  const settings = [...pairs, ...theirs.own];
  const home = env.HOME ?? '/';
  const folder = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'git');
  const read = [];
  for (const [key, name] of Object.entries(NAMED_FILES)) {
    const set = settings.findLast(([other]) => other === key)?.[1];
    let path = join(folder, name);
    if (set !== undefined) {
      const there = await expanded(set, env);
      path = there ?? path;
    }
    // One without a full path is in the checkout.
    if (isAbsolute(path)) {
      // An absent default needs no copy. Clear the setting so Git in the
      // jail cannot open a file created there after this check.
      if (set === undefined) {
        const found = await lstatOrNull(path);
        if (!found) {
          settings.push([key, '']);
          continue;
        }
      }
      const named = theirs.own.some(([other]) => other === key);
      const uid = named ? theirs.uid : undefined;
      const file = await patternsFile(key, path, { home, copies, uid });
      settings.push([key, file ?? '']);
      if (file) {
        read.push(file);
      }
    }
  }
  return { pairs: [...settings, ...strictFilters(settings)], read };
};

/**
 * Splits the settings a caller passes in the environment from the rest.
 *
 * @param {Record<string, string>} env - The command's environment
 * @returns {{ given: GitConfigPair[], variables: Record<string, string> }} The
 * settings, and git's other variables without a login
 */
export const splitEnv = env => {
  /** @type {GitConfigPair[]} */
  const given = [];
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT ?? 0); i++) {
    given.push([
      env[`GIT_CONFIG_KEY_${i}`] ?? '',
      env[`GIT_CONFIG_VALUE_${i}`] ?? '',
    ]);
  }
  const variables = Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        name === 'TZ' ||
        (name.startsWith('GIT_') &&
          !name.startsWith('GIT_CONFIG_') &&
          !GIT_AUTH_ENV.includes(name))
    )
  );
  return { given, variables };
};
