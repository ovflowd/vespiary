/**
 * The Git settings of the daemon's user that its Git needs in the jail, which
 * does not see that user's files.
 */
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { lstatOrNull, readTextFile } from '#core/fs.mjs';
import { commandFailure, runCommand } from '#core/process.mjs';

import { COMMAND_PROBE_TIMEOUT_MS } from './constants.mjs';
import { BWRAP } from './git-jail-command.mjs';

/** @import { GitConfigPair, GitFolders } from './types.d.ts' */

/** How long settings read once are used again. */
const FRESH_MS = 5000;

/**
 * What each kind of command needs. Settings that can hold a login go only to
 * commands with a remote.
 */
export const NEEDED = {
  // What is committed: which files, line endings, and what filters make of them.
  files:
    /^(safe\.directory$|core\.(autocrlf|eol|safecrlf|excludesfile|attributesfile)$|filter\.)/,
  // Without them a commit that was to be signed would be made unsigned.
  commit: /^(commit\.gpgsign$|gpg\.|user\.signingkey$)/,
  // Where a remote is.
  address: /^(safe\.directory$|url\.)/,
  network:
    /^(safe\.directory$|url\.|protocol\.|http\.(?!.*(cookiefile|sslkey|sslcert)$))/,
};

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

/** Longer than any branch name. */
const HEAD_MAX = 8192;

/**
 * The branch of a checkout.
 *
 * @param {string} gitDir - Its Git folder
 * @returns {Promise<string>} The name, or one that no branch has
 */
const branchOf = async gitDir => {
  const head = await readTextFile(join(gitDir, 'HEAD'), { maxBytes: HEAD_MAX });
  return /^ref: refs\/heads\/(.+)\n$/.exec(head ?? '')?.[1] ?? '.none';
};

/**
 * Lists the settings in an empty Git folder on the same branch. Where the real
 * folder can still be seen, it writes nothing.
 */
const LIST = `test ! -e "$GIT_DIR/HEAD" || { echo "$GIT_DIR is not hidden" >&2; exit 1; }
mkdir -p "$GIT_DIR/objects" "$GIT_DIR/refs" && printf 'ref: refs/heads/%s\\n' "$1" >"$GIT_DIR/HEAD" || exit 1
exec git config --null --includes --list`;

/**
 * Reads the settings of the system and the user, outside any repository.
 *
 * @param {Record<string, string>} env - An environment without a repository
 * @returns {Promise<GitConfigPair[]>} Keys and values, in order
 */
const readSettings = async env => {
  const listed = await runCommand(
    'git',
    ['config', '--null', '--includes', '--list'],
    { cwd: '/', env, timeoutMs: COMMAND_PROBE_TIMEOUT_MS }
  );
  if (listed.code !== 0) {
    throw conflict(
      `could not read the Git config of the daemon's user: ${commandFailure(listed)}`
    );
  }
  return parseSettings(listed.stdout);
};

/**
 * Reads the same settings with what they include for one repository only. Git
 * itself decides which conditions hold. It sees an empty Git folder in the place
 * of the real one, so of what jobs left there only the name of the branch
 * counts.
 *
 * @param {GitFolders & { branch: string }} at - The Git folders of the command,
 * and the branch it is on
 * @param {Record<string, string>} env - An environment without a repository
 * @returns {Promise<GitConfigPair[]>} Keys and values, in order
 */
const readSettingsFor = async ({ common, gitDir, branch }, env) => {
  const options = { cwd: '/', env, timeoutMs: COMMAND_PROBE_TIMEOUT_MS };
  const url = String.raw`^remote\..*\.url$`;
  const config = join(common, 'config');
  const remotes = await runCommand(
    'git',
    ['config', '-f', config, '--null', '--get-regexp', url],
    options
  );
  // It says 1 for a repository without a remote.
  if (remotes.code !== 0 && remotes.code !== 1) {
    throw conflict(`could not read ${config}: ${commandFailure(remotes)}`);
  }
  const hidden = await realpath(common);
  const listed = await runCommand(
    BWRAP,
    [
      '--unshare-user',
      '--unshare-pid',
      '--unshare-net',
      '--die-with-parent',
      '--new-session',
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--tmpfs',
      hidden,
      '--',
      '/bin/sh',
      '-c',
      LIST,
      'sh',
      branch,
    ],
    {
      ...options,
      env: {
        ...env,
        ...settingsEnv(parseSettings(remotes.stdout)),
        GIT_DIR: gitDir,
      },
    }
  );
  if (listed.code !== 0) {
    throw conflict(
      `could not read what the Git config of the daemon's user includes with includeIf: ${commandFailure(listed)}`
    );
  }
  return parseSettings(listed.stdout);
};

/** @type {Map<string, { at: number, pairs: Promise<GitConfigPair[]> }>} */
const known = new Map();

/**
 * Reads settings, or takes the ones read a moment ago.
 *
 * @param {string} key - What they depend on
 * @param {() => Promise<GitConfigPair[]>} read - Reads them
 * @returns {Promise<GitConfigPair[]>} Keys and values, in order
 */
const recent = (key, read) => {
  const now = Date.now();
  const entry = known.get(key);
  if (entry && now - entry.at <= FRESH_MS) {
    return entry.pairs;
  }
  for (const [old, { at }] of known) {
    if (now - at > FRESH_MS) {
      known.delete(old);
    }
  }
  const pairs = read();
  known.set(key, { at: now, pairs });
  return pairs;
};

/**
 * The settings a command in the jail gets from the daemon's user.
 *
 * @param {Record<string, string>} env - The daemon's environment for git
 * @param {keyof typeof NEEDED} kind - What the command does
 * @param {GitFolders} [at] - The Git folders it works on, for what the user's
 * settings include on a condition
 * @returns {Promise<GitConfigPair[]>} Keys and values, in order
 */
export const userSettings = async (env, kind, at) => {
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
  const alone = outside(plain);
  let pairs = await recent(key, () => readSettings(alone));
  if (at && pairs.some(([name]) => name.startsWith('includeif.'))) {
    const branch = await branchOf(at.gitDir);
    const place = [key, at.common, at.gitDir, branch].join('\0');
    pairs = await recent(place, () =>
      readSettingsFor({ ...at, branch }, alone)
    );
  }
  return pairs.filter(([name]) => NEEDED[kind].test(name));
};
