/**
 * The Git jail. Where jobs run as a user of their own, the daemon's Git still
 * works in the clones and checkouts that they share. Each of these commands runs
 * in bubblewrap and sees only the system's programs, the one Git folder and the
 * one checkout it is for.
 *
 * `runGit` in git.mjs is the only way to start Git, and asks here first.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { REAL_COMMITS_ENV, SECOND_MS } from '#core/constants.mjs';
import { VespiaryError } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';
import { keepGroupOut } from '#core/umask.mjs';
import { GIT_DIR as OWN_FILES } from '#git/constants.mjs';

import { guardList } from '../checkout-list.mjs';
import { GIT_TIMEOUTS, SANDBOX_PROBE_STDERR_MAX } from '../constants.mjs';
import { gitConflict } from '../git-said.mjs';
import { assertMayMove } from '../own-branch.mjs';
import { userId } from '../user-id.mjs';
import { BWRAP, jailArguments, systemFolders } from './command.mjs';
import { writeFilter } from './filter.mjs';
import { assertFixed, jobsRunAs, within } from './fixed.mjs';
import { guardShared, placeOf, touchesJobs } from './places.mjs';
import { openRemote } from './remote.mjs';
import { fileSettings, splitEnv } from './settings.mjs';
import { separateCommit, signingNeeds, WHERE } from './signing.mjs';
import { settingsEnv, userSettings } from './user.mjs';

/** @import { CommandResult, Paths } from '#core/types.d.ts' */
/**
 * @import {
 *   GitConfigPair,
 *   GitFolders,
 *   GitOptions,
 *   JailPlace,
 *   JailRemote,
 * } from '../types.d.ts'
 */

/**
 * @typedef {object} JailedCommand
 * @property {string} command - The program
 * @property {string[]} args - Its arguments
 * @property {Record<string, string>} env - Its environment
 * @property {string} cwd - Where it starts
 * @property {number} timeoutMs - When to give up on the jail itself
 * @property {(result: CommandResult) => CommandResult} read - Turns the jail's
 * result into git's, and throws when it was not git that failed
 * @property {(result: CommandResult) => Promise<CommandResult>} [finish] - What
 * is left to do after it
 * @property {() => Promise<void>} close - Ends what runs outside for it
 */

/** Git could not run in the jail. Never an answer of Git, so no probe takes it
 * for one, and never a reason to run without the jail. */
export class JailError extends VespiaryError {
  /** @param {string} reason - What bubblewrap said */
  constructor(reason) {
    super('E_UNAVAILABLE', `Git cannot run in its sandbox: ${reason}`);
  }
}

/** Commands that reach a remote. */
const REMOTE = new Set(['clone', 'fetch', 'push', 'ls-remote', 'lfs']);

/** Commands that ask for the address of a remote, or for settings. */
const ADDRESS = new Set(['remote', 'ls-remote', 'config']);

/** Set for every command, before its own settings. Work in the background would
 * end with the jail. */
const DEFAULTS = [
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'core.splitIndex=false',
  'rerere.enabled=false',
  'maintenance.auto=false',
  'gc.auto=0',
  'branch.autoSetupMerge=false',
].flatMap(pair => ['-c', pair]);

/** The environment every command in the jail has. */
const BASE_ENV = Object.freeze({
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/tmp',
  TMPDIR: '/tmp',
  LC_ALL: 'C',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  ...REAL_COMMITS_ENV,
  // `loadLfs` has loaded the files before. One that is missing stays a pointer.
  GIT_LFS_SKIP_DOWNLOAD_ERRORS: '1',
});

/** How long the jail may outlive the time limit of its command. */
const SLACK_MS = 20 * SECOND_MS;

/** The time limit of a short command of the jail itself. */
const SHORT_MS = 60 * SECOND_MS;

const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** What Git says when a filter fails that it cannot do without. */
const FILTER_FAILED = /(?:clean|smudge) filter '?.+?'? failed$/m;

/** Exit statuses of timeout(1). */
const TIMED_OUT = new Set([124, 137]);

/**
 * @typedef {object} Jail
 * @property {Paths} paths - The home's paths
 * @property {string} bwrap - Bubblewrap
 * @property {Map<string, Promise<string>>} filters - The filters written so far
 */

/** @type {Map<string, Jail>} */
const jails = new Map();

/**
 * The jobs of this home have a user of their own, in this process's group. From
 * now on Git runs in the jail wherever they can write, and what other programs
 * of the daemon make is not theirs to change.
 *
 * @param {Paths} paths - The home's paths
 * @param {string} [bwrap] - Another bubblewrap, for tests
 * @returns {void}
 */
export const useJail = (paths, bwrap) => {
  keepGroupOut();
  if (bwrap || !jails.has(paths.home)) {
    jails.set(paths.home, {
      paths,
      bwrap: bwrap ?? BWRAP,
      filters: new Map(),
    });
  }
};

/**
 * The same for the jobs of a user, whose files Git then follows nowhere.
 *
 * @param {Paths} paths - The home's paths
 * @param {string} user - The user that jobs run as
 * @returns {Promise<void>}
 */
export const useJailFor = async (paths, user) => {
  useJail(paths);
  const uid = await userId(user);
  if (uid !== null) {
    jobsRunAs(uid);
  }
};

/**
 * Forgets a home, for tests with more than one daemon in a process.
 *
 * @param {Paths} paths - The home's paths
 * @returns {void}
 */
export const dropJail = paths => {
  jails.delete(paths.home);
};

/**
 * Whether jobs of a home have a user of their own.
 *
 * @param {Paths} paths - The home's paths
 * @returns {boolean} True where Git runs in the jail
 */
export const hasJail = paths => jails.has(paths.home);

/**
 * Where the git command is in the arguments, after git's own options.
 *
 * @param {string[]} args - git's arguments
 * @returns {number} Its index
 */
const commandIndex = args => {
  let index = 0;
  while (args[index]?.startsWith('-')) {
    index += /^-[cC]$/.test(args[index]) ? 2 : 1;
  }
  return index;
};

/**
 * The user's own settings a local command needs.
 *
 * @param {string} command - The git command
 * @param {Record<string, string>} env - The daemon's environment for git
 * @param {{ copies: string, at?: GitFolders, common?: string }} places - A
 * closed folder for copies, the Git folders it works on, and the shared one of a
 * repository of the owner
 * @returns {Promise<{ pairs: GitConfigPair[], read: string[] }>} Keys and values,
 * and the files they name
 */
const localSettings = async (command, env, { copies, at, common }) => {
  if (ADDRESS.has(command)) {
    // Without conditions, as for clone, fetch and push: a remote has one address.
    const pairs = await userSettings(env, 'address');
    return { pairs, read: [] };
  }
  return fileSettings(env, copies, { at, common });
};

/**
 * Puts a second place on top of the first.
 *
 * @param {JailPlace} place - What the command works on
 * @param {Partial<JailPlace>} more - What it needs besides
 * @returns {JailPlace} Both
 */
const joinPlaces = (place, more) => ({
  ...place,
  network: more.network,
  sockets: more.sockets || more.network,
  own: [...(place.own ?? []), ...(more.own ?? [])],
  read: [...(place.read ?? []), ...(more.read ?? [])],
});

/**
 * Reads the outcome of a jailed command.
 *
 * @param {number} timeoutMs - The command's time limit
 * @param {Pick<JailRemote, 'said' | 'missing'>} more - What else there is to say
 * @returns {JailedCommand['read']} The reader
 */
const reader = (timeoutMs, more) => result => {
  if (
    result.code === 126 ||
    result.code === 127 ||
    result.errorCode === 'ENOENT' ||
    (result.code === 1 && result.stderr.startsWith('bwrap: '))
  ) {
    throw new JailError(
      (result.stderr.trim() || String(result.error)).slice(
        0,
        SANDBOX_PROBE_STDERR_MAX
      )
    );
  }
  if (result.code !== null && TIMED_OUT.has(result.code)) {
    return {
      ...result,
      code: null,
      error: `timed out after ${timeoutMs} ms`,
      errorCode: 'ETIMEDOUT',
    };
  }
  const hint =
    result.code !== 0 && FILTER_FAILED.test(result.stderr)
      ? 'Filters run in the sandbox of Git, which shows only programs in /usr.\n'
      : '';
  // Of long messages only the start is shown, and Git's reason matters more.
  const words = [more.said?.(), result.stderr, hint, more.missing];
  return { ...result, stderr: words.join('') };
};

/**
 * The home a command belongs to comes first, for the folders it needs there.
 *
 * @param {JailPlace} place - What the command works on
 * @returns {Jail[]} The remaining jail order is preserved.
 */
const sortedJails = place => {
  const all = [...jails.values()].toReversed();
  const used = [place.common, ...(place.own ?? []), place.cwd];
  const own = all.find(({ paths }) =>
    used.some(path => path && within(paths.home, path))
  );
  return own ? [own, ...all.filter(jail => jail !== own)] : all;
};

/**
 * Whether a command works on a checkout, whose own Git folder jobs can write.
 *
 * @param {GitFolders | undefined} at - Its Git folders
 * @returns {at is GitFolders} False for the repository itself
 */
const isCheckout = at => at !== undefined && at.gitDir !== at.common;

/**
 * Whether a command gets a new Git folder: a commit in a checkout, or one that
 * Vespiary signs.
 *
 * @param {string} command - The git command
 * @param {GitFolders | undefined} at - Its Git folders
 * @param {Partial<JailPlace>} place - What it needs besides
 * @returns {boolean} True for these commits
 */
const isSeparate = (command, at, { sockets }) =>
  command === 'commit' && (isCheckout(at) || Boolean(sockets));

/**
 * What a command needs besides its folders: settings, and a login or signature
 * if it is one of the few that get one.
 *
 * @param {Paths[]} homes - The homes, the command's own first
 * @param {{ command: string, args: string[], rest: string[] }} git - The git
 * command, all its arguments, and those after it
 * @param {{ env: Record<string, string>, given: GitConfigPair[], at?: GitFolders }} options
 * - Its environment, the settings in it, and its Git folders
 * @returns {Promise<JailRemote>} What to add
 */
const needsOf = async (homes, { command, args, rest }, { env, given, at }) => {
  if (REMOTE.has(command) && !rest.includes('--get-url')) {
    return openRemote(homes, command, args, { env, given });
  }
  const own = given.filter(([key]) => !/^(credential|http)\./.test(key));
  const theirs =
    at && !homes.some(({ reposDir }) => within(reposDir, at.common));
  const copies = join(homes[0].home, OWN_FILES);
  const user = await localSettings(command, env, {
    copies,
    at,
    common: theirs ? at.common : undefined,
  });
  if (command !== 'commit') {
    return {
      env: { GIT_NO_LAZY_FETCH: '1' },
      pairs: [...user.pairs, ...own],
      place: { read: user.read },
    };
  }
  const signing = await signingNeeds(args, env, copies);
  // Vespiary's own signing takes nothing from the user's.
  let usual = /** @type {GitConfigPair[]} */ ([]);
  if (!signing.place.read) {
    usual = await userSettings(env, 'commit', at);
    if (isCheckout(at)) {
      // The folder that the commit is made in has none of the repository's.
      usual.push(['include.path', join(at.common, 'config')]);
    }
  }
  const read = [...user.read, ...(signing.place.read ?? [])];
  return {
    env: { GIT_NO_LAZY_FETCH: '1', ...signing.env },
    pairs: [...user.pairs, ...usual, ...own],
    place: { ...signing.place, read },
    missing: signing.missing,
  };
};

/**
 * The Git folders that the user's conditions are about.
 *
 * @param {JailPlace} place - What the command works on
 * @param {Record<string, string>} env - Its environment
 * @returns {GitFolders | undefined} The shared one and the checkout's own
 */
const gitFolders = ({ common, gitDir, settings }, { GIT_DIR }) => {
  // One that only edits a settings file needs none of the user's.
  if (!common || settings) {
    return undefined;
  }
  // A private repository that borrows the objects is no place of the project.
  const pinned = GIT_DIR && within(common, GIT_DIR) ? GIT_DIR : undefined;
  return { common, gitDir: gitDir ?? pinned ?? common };
};

/**
 * Puts a git command into the jail if it works on anything that jobs can write.
 *
 * @param {string[]} args - git's arguments
 * @param {GitOptions} options - Where it runs, with what
 * @returns {Promise<JailedCommand | null>} What to run, or null for a command
 * that no job can reach
 * @throws {JailError} When the jail cannot be set up
 */
export const jailed = async (args, options) => {
  if (jails.size === 0) {
    return null;
  }
  const index = commandIndex(args);
  const command = args[index] ?? '';
  const rest = args.slice(index + 1);
  const homes = [...jails.values()].map(({ paths }) => paths);
  const found = await placeOf(homes, command, rest, options);
  if (!found) {
    if (touchesJobs(homes, args, options)) {
      throw new Error(`git ${command} was started without naming its folders`);
    }
    return null;
  }

  const [jail, ...others] = sortedJails(found);
  const all = [jail, ...others].map(({ paths }) => paths);
  await guardShared(all, found);
  await guardList(found);
  const { variables, ...split } = splitEnv(options.env);
  const at = gitFolders(found, options.env);
  const more = await needsOf(
    all,
    { command, args, rest },
    { env: options.env, given: split.given, at }
  );
  try {
    const timeoutMs = options.timeoutMs ?? GIT_TIMEOUTS.default;
    const plain = command === 'config' || command === 'maintenance';
    const git = ['git', ...(plain ? [] : DEFAULTS), ...args];
    const argv = found.argv ?? git;
    const env = { ...BASE_ENV, ...variables, ...found.env };
    if (isSeparate(command, at, more.place)) {
      const commit = await commitJail(jail, found, more, {
        argv,
        env,
        timeoutMs,
        branch: options.branch ?? '',
      });
      return commit;
    }
    const built = await buildJail(jail, joinPlaces(found, more.place), {
      argv: more.env.JAIL_CONFIG ? withConfig(argv) : argv,
      seconds: Math.ceil(timeoutMs / SECOND_MS),
    });
    return {
      command: built[0],
      args: built.slice(1),
      env: { ...env, ...settingsEnv(more.pairs), ...more.env },
      cwd: '/',
      timeoutMs: timeoutMs + SLACK_MS,
      read: reader(timeoutMs, more),
      close: more.close ?? (async () => {}),
    };
  } catch (error) {
    await more.close?.();
    throw error;
  }
};

/**
 * Settings for the other side of a remote that is a folder. Git starts that side
 * without the settings of this one, except for a file.
 *
 * @param {string[]} argv - The command
 * @returns {string[]} The same after writing them
 */
const withConfig = argv => [
  '/bin/sh',
  '-c',
  'printf %s "$JAIL_CONFIG" >/tmp/gitconfig; GIT_CONFIG_GLOBAL=/tmp/gitconfig exec "$@"',
  'sh',
  ...argv,
];

/**
 * @param {Jail} jail - The home's jail
 * @param {JailPlace} place - What the command works on
 * @param {{ argv: string[], seconds: number }} command - What to run
 * @returns {Promise<string[]>} The command line
 */
const buildJail = async (jail, place, command) => {
  await assertFixed(
    [...jails.values()].map(({ paths }) => paths),
    place
  );
  const kind = {
    sockets: Boolean(place.sockets),
    shared: Boolean(place.common),
  };
  const key = JSON.stringify(kind);
  const written = jail.filters.get(key) ?? writeFilter(jail.paths.home, kind);
  jail.filters.set(key, written);
  let filter;
  try {
    filter = await written;
  } catch (error) {
    jail.filters.delete(key);
    throw new JailError(/** @type {Error} */ (error).message);
  }
  const system = await systemFolders();
  return jailArguments({ bwrap: jail.bwrap, filter, system }, place, command);
};

/**
 * Runs a short command of the jail itself.
 *
 * @param {Jail} jail - The home's jail
 * @param {JailPlace} place - What it works on
 * @param {{ argv: string[], env?: Record<string, string> }} command - What to run
 * @returns {Promise<CommandResult>} The result
 * @throws {JailError} When the jail does not work
 */
const runShort = async (jail, place, { argv, env = BASE_ENV }) => {
  const [command, ...args] = await buildJail(jail, place, {
    argv,
    seconds: SHORT_MS / SECOND_MS,
  });
  const result = await runCommand(command, args, {
    cwd: '/',
    env,
    timeoutMs: SHORT_MS + SLACK_MS,
  });
  return reader(SHORT_MS, {})(result);
};

/**
 * Prepares a commit in a checkout: see `separateCommit`.
 *
 * @param {Jail} jail - The home's jail
 * @param {JailPlace} place - The checkout
 * @param {JailRemote} more - Its settings, and what a signing program needs
 * @param {{ argv: string[], env: Record<string, string>, timeoutMs: number, branch: string }} command
 * - The commit, and the job's branch
 * @returns {Promise<JailedCommand>} What to run
 */
const commitJail = async (jail, place, more, command) => {
  const { argv, env, timeoutMs, branch } = command;
  const { common = '', tree: root = '' } = place;
  const { GIT_DIR: gitDir = common, GIT_COMMON_DIR: _, ...rest } = env;
  const git = ['git', ...DEFAULTS];
  const at = await runShort(jail, place, {
    argv: ['/bin/sh', '-c', WHERE, 'sh', ...git],
    env,
  });
  const [head = '', ref = 'HEAD'] = at.stdout.trim().split('\n').toReversed();
  if (!OBJECT_ID.test(head)) {
    throw gitConflict('the checkout has no commit', at.stderr);
  }
  if (gitDir !== common && ref !== 'HEAD') {
    await assertMayMove({ common, root, ref, branch }, () =>
      runShort(jail, place, {
        argv: [...git, 'worktree', 'list', '--porcelain', '-z'],
        env: { ...env, GIT_DIR: common },
      })
    );
  }
  const first = await separateCommit({ common, gitDir, head, ref, root }, argv);
  const built = await buildJail(jail, joinPlaces(first.place, more.place), {
    argv: first.argv,
    seconds: Math.ceil(timeoutMs / SECOND_MS),
  });
  const read = reader(timeoutMs, more);
  return {
    command: built[0],
    args: built.slice(1),
    env: { ...rest, ...settingsEnv(more.pairs), ...more.env, ...first.env },
    cwd: '/',
    timeoutMs: timeoutMs + SLACK_MS,
    read,
    /**
     * @param {CommandResult} result - The outcome of the commit
     * @returns {Promise<CommandResult>}
     * The original output with the saved object ID removed, or the recovery error.
     */
    async finish(result) {
      const id = /(?:^|\n)([a-f0-9]+)\n$/.exec(result.stdout)?.[1] ?? '';
      if (result.code !== 0 || !OBJECT_ID.test(id)) {
        return result;
      }
      const moved = await runShort(jail, place, {
        argv: first.finish(id),
        env,
      });
      return moved.code === 0
        ? { ...result, stdout: result.stdout.slice(0, -id.length - 1) }
        : moved;
    },
    /** Nothing runs outside for it. */
    close: async () => {},
  };
};

/**
 * Tries the jail as this process, in the unit it runs in.
 *
 * @param {Paths} paths - The home's paths
 * @returns {Promise<string | null>} Why it does not work, or null
 */
export const jailProblem = async paths => {
  const jail = jails.get(paths.home);
  if (!jail) {
    return null;
  }
  await mkdir(paths.reposDir, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(paths.reposDir, 'probe-'));
  try {
    const { code, error, stderr } = await runShort(
      jail,
      { own: [dir], cwd: dir },
      { argv: ['git', '--version'] }
    );
    return code === 0
      ? null
      : `Git cannot run in its sandbox: ${error ?? (stderr.trim() || `exit code ${code}`)}`;
  } catch (error) {
    return /** @type {Error} */ (error).message;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};
