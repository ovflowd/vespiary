/**
 * The Git settings of the daemon's user that its Git needs in the jail, which
 * does not see that user's files.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import {
  lstatOrNull,
  openNoFollow,
  pathExists,
  writeFileAtomic,
} from '#core/fs.mjs';
import { commandFailure, runCommand } from '#core/process.mjs';

import { COMMAND_PROBE_TIMEOUT_MS, GIT_AUTH_ENV } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';
import { fixedFile, takeWrites, within } from './git-jail-fixed.mjs';

/** @import { GitConfigPair } from './types.d.ts' */

/** Variables with a proxy or the certificates to trust. */
const NETWORK_ENV = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];

/** How long settings read once are used again. */
const FRESH_MS = 5000;

/**
 * What each kind of command needs. Settings that can hold a login go only to
 * commands with a remote.
 */
const NEEDED = {
  // What is committed: which files, line endings, and Git LFS instead of whole
  // files.
  files:
    /^(safe\.directory$|core\.(autocrlf|eol|safecrlf|excludesfile|attributesfile)$|filter\.lfs\.)/,
  // Without them a commit that was to be signed would be made unsigned.
  commit: /^(commit\.gpgsign$|gpg\.|user\.signingkey$)/,
  // Where a remote is.
  address: /^(safe\.directory$|url\.)/,
  network:
    /^(safe\.directory$|url\.|protocol\.|http\.(?!.*(cookiefile|sslkey|sslcert)$))/,
};

/** @type {Map<string, { at: number, pairs: Promise<GitConfigPair[]> }>} */
const known = new Map();

/**
 * Splits `git config --null --list`.
 *
 * @param {string} list - git's output
 * @returns {GitConfigPair[]} Keys and values, in order
 */
export const parseSettings = list =>
  list
    .split('\0')
    .filter(Boolean)
    .map(entry => {
      const end = entry.indexOf('\n');
      return end < 0
        ? [entry, 'true']
        : [entry.slice(0, end), entry.slice(end + 1)];
    });

/**
 * The environment for a command that no repository belongs to.
 *
 * @param {Record<string, string>} env - The daemon's environment for git
 * @returns {Record<string, string>} The same without a repository
 */
export const outside = env => ({
  ...Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        !/^GIT_(DIR|COMMON_DIR|WORK_TREE|OBJECT_DIRECTORY)$/.test(name)
    )
  ),
  GIT_DIR: '/dev/null',
});

/**
 * Reads the settings of the system and the user, outside any repository.
 *
 * @param {Record<string, string>} env - The daemon's environment for git
 * @returns {Promise<GitConfigPair[]>} Keys and values, in order
 */
const readSettings = async env => {
  const { code, stdout } = await runCommand(
    'git',
    ['config', '--null', '--includes', '--list'],
    { cwd: '/', env: outside(env), timeoutMs: COMMAND_PROBE_TIMEOUT_MS }
  );
  return code === 0 ? parseSettings(stdout) : [];
};

/**
 * The settings a command in the jail gets from the daemon's user.
 *
 * @param {Record<string, string>} env - The daemon's environment for git
 * @param {keyof typeof NEEDED} kind - What the command does
 * @returns {Promise<GitConfigPair[]>} Keys and values, in order
 */
export const userSettings = async (env, kind) => {
  // The command's own settings come with it and are not the user's.
  const plain = Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !/^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(name)
    )
  );
  const home = plain.HOME ?? '/';
  const files = [
    join(home, '.gitconfig'),
    join(plain.XDG_CONFIG_HOME ?? join(home, '.config'), 'git', 'config'),
    '/etc/gitconfig',
  ];
  const stamps = [];
  for (const file of files) {
    const info = await lstatOrNull(file);
    stamps.push(file, info?.mtimeMs, info?.size);
  }
  const key = [
    ...stamps,
    plain.GIT_CONFIG_GLOBAL,
    plain.GIT_CONFIG_NOSYSTEM,
  ].join('\0');
  let entry = known.get(key);
  if (!entry || Date.now() - entry.at > FRESH_MS) {
    entry = { at: Date.now(), pairs: readSettings(plain) };
    known.set(key, entry);
  }
  const pairs = await entry.pairs;
  return pairs.filter(([name]) => NEEDED[kind].test(name));
};

/**
 * What a program in the jail needs to reach a host like the daemon does.
 *
 * @param {Record<string, string>} env - The command's environment
 * @param {string[]} [more] - Other certificates to trust
 * @returns {Promise<{ env: Record<string, string>, read: string[] }>} The
 * variables, and the certificates that exist
 */
export const networkNeeds = async (env, more = []) => {
  const names = NETWORK_ENV.filter(name => env[name]);
  const variables = Object.fromEntries(names.map(name => [name, env[name]]));
  const files = [
    variables.NODE_EXTRA_CA_CERTS,
    variables.SSL_CERT_FILE,
    variables.SSL_CERT_DIR,
    ...more,
  ];
  const read = [];
  for (const file of files.filter(name => name !== undefined)) {
    const found = await pathExists(file);
    if (found) {
      read.push(file);
    }
  }
  return { env: variables, read };
};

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

/** Longer ones are no lists of patterns. */
const PATTERNS_MAX = 1024 * 1024;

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
 * Copies a file that was checked. The jail gets the copy, so nobody can put
 * another file in its place meanwhile.
 *
 * @param {string} file - The file, without links
 * @param {import('node:fs').Stats} info - What was checked
 * @param {string} folder - A closed folder of the daemon
 * @returns {Promise<string>} The copy
 */
export const copyChecked = async (file, info, folder) => {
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
  const buffer = Buffer.alloc(PATTERNS_MAX + 1);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
  if (bytesRead > PATTERNS_MAX) {
    throw conflict(`${file} is larger than 1 MiB`);
  }
  const text = buffer.subarray(0, bytesRead);
  const name = createHash('sha256').update(text).digest('hex');
  const copy = join(folder, `patterns-${name}`);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmodNoFollow(folder, 0o700);
  const intact = await isIntact(copy, text);
  if (!intact) {
    await writeFileAtomic(copy, text, { mode: 0o600 });
  }
  return copy;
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

/**
 * @param {string} value - A path as Git's settings have it
 * @param {Record<string, string>} env - The daemon's environment for git
 * @returns {Promise<string>} The same without a `~` or `~user` in front
 */
export const expanded = async (value, env) => {
  if (!value.startsWith('~')) {
    return value;
  }
  const key = 'core.excludesFile';
  const args = ['-c', `${key}=${value}`, 'config', '--type=path', '--get', key];
  const result = await runCommand('git', args, {
    cwd: '/',
    env: { ...outside(env), GIT_DIR: '/dev/null' },
    timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
  });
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
 * @param {string} [common] - The Git folder of a repository that is not
 * Vespiary's own
 * @returns {Promise<{ pairs: GitConfigPair[], read: string[] }>} Keys and values
 * in order, and the files
 */
export const fileSettings = async (env, copies, common) => {
  const pairs = await userSettings(env, 'files');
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
      path = await expanded(set, env);
    }
    // One without a full path is in the checkout.
    if (isAbsolute(path)) {
      const named = theirs.own.some(([other]) => other === key);
      const uid = named ? theirs.uid : undefined;
      const file = await patternsFile(key, path, { home, copies, uid });
      settings.push([key, file ?? '']);
      if (file) {
        read.push(file);
      }
    }
  }
  return { pairs: settings, read };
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

/**
 * Settings as variables. The command line stays free of them.
 *
 * @param {GitConfigPair[]} pairs - Keys and values, in order
 * @returns {Record<string, string>} The variables
 */
export const settingsEnv = pairs => ({
  GIT_CONFIG_COUNT: String(pairs.length),
  ...Object.fromEntries(
    pairs.flatMap(([key, value], i) => [
      [`GIT_CONFIG_KEY_${i}`, key],
      [`GIT_CONFIG_VALUE_${i}`, value],
    ])
  ),
});
