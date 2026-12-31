import { homedir } from 'node:os';
import { delimiter, dirname, resolve } from 'node:path';

import { configLocation } from '#config/bootstrap.mjs';
import { forbidden } from '#core/errors.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { isRoot, othersOnTheWay } from '#core/owners.mjs';
import { createPaths } from '#core/paths.mjs';
import { runCommand } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';
import { redactUserinfo } from '#core/url.mjs';
import { SIGNER_DEFAULTS } from '#security/constants.mjs';

import { SYSTEM_BIN_DIRS } from './constants.mjs';
import { clientConfig } from './root-config.mjs';
import { lookupAccount } from './service-account.mjs';
import { stableNodePath } from './system.mjs';
import { installedHome } from './systemd.mjs';

/** @import { Command } from 'commander' */
/** @import { Entry } from '#core/owners.mjs' */
/** @import { Io } from './types.d.ts' */

/**
 * Commands that run with their caller's rights and choose nothing for root:
 * the daemon and its entry points, and those that read no home.
 */
const UNCHANGED = new Set([
  'daemon',
  'exec-wrapper',
  'gate',
  'git-sign',
  'install completion',
  'sign',
  'signer serve',
  'version',
]);

/**
 * Commands that may run as root next to another user's home. They read plain
 * fields of its config at most and ask its daemon; everything else is refused.
 */
const INSTALLERS = new Set([
  'init',
  'install agents',
  'install gpu',
  'install postgres',
  'install runners',
  'install runtime',
  'install service',
  'install system-updates',
  'install tools',
  'signer setup',
]);

/** Commands that, as root, look for the system service and only ask it. */
const ASKS_SERVICE = /^updates /;

/** Installers that put programs into the caller's own home. */
const OWN_SOFTWARE = new Set([
  'install agents',
  'install runtime',
  'install tools',
]);

/** Shells of accounts nobody logs in to, for which `sudo -i` fails. */
const NO_LOGIN = /\/(?:nologin|false)$/;

/** Why init installs no service as root, and what to run instead. */
export const ROOT_INIT =
  'as root, init installs no service: its daemon would run as root. Create a user for it, run vespiary init as that user, then sudo vespiary install service --systemd-system --user <user> --home <its data directory> (docs/deployment/bare-metal.md)';

/** Options that take a path, which a command started elsewhere needs whole. */
const PATH_OPTION = /^--(?:config|home|key-dir|prefix|socket)$/;

/** Options whose value may be a secret, which a printed line must not hold. */
const SECRET_OPTION = /^--.*(?:code|key|password|secret|token)$/;

/** What names a secret without being one: stdin, a file or a variable. */
const SECRET_SOURCE = /^(?:-$|@|env:)/;

/** Where programs put temporary files, some of which root then runs. */
const TEMP_FOLDERS = ['TMPDIR', 'TMP', 'TEMP'];

/** What chooses the daemon of a command. sudo passes none of it on. */
const TARGET_PATHS = ['VESPIARY_HOME', 'VESPIARY_CONFIG', 'VESPIARY_SOCKET'];

/**
 * A command root was given.
 *
 * @typedef {object} RootCall
 * @property {string[]} args - Its arguments
 * @property {NodeJS.ProcessEnv} env - Its environment, with root's PATH
 * @property {string} cwd - Its working directory
 * @property {string} [home] - The data directory it would use, if any
 * @property {string} [service] - The installed service's data directory, when
 * that is the one meant
 */

/**
 * An option's value as a printed command holds it: a path whole, and in place
 * of a secret the way to be asked for it.
 *
 * @param {string} option - The option, or whatever stands before the value
 * @param {string} value - The value
 * @param {string} cwd - The working directory
 * @returns {string} What to print
 */
const printedValue = (option, value, cwd) => {
  if (PATH_OPTION.test(option)) {
    return resolve(cwd, value);
  }

  return SECRET_OPTION.test(option) &&
    !SECRET_SOURCE.test(value) &&
    !value.startsWith('--')
    ? '-'
    : value;
};

/**
 * The shell command that runs a refused one as the user it is about: the same
 * arguments and the same daemon, wherever that user's shell starts.
 *
 * @param {string[]} user - What names the user to sudo, with its options
 * @param {RootCall} call - The refused command
 * @returns {string} The command line
 */
const sudoCommand = (user, { args, env, cwd, service }) => {
  const vars = TARGET_PATHS.flatMap(name => {
    const value = env[name];

    return value ? [`${name}=${resolve(cwd, value)}`] : [];
  });
  const url = env.VESPIARY_URL
    ? [`VESPIARY_URL=${redactUserinfo(env.VESPIARY_URL)}`]
    : [];
  const installed = service ? [`VESPIARY_HOME=${service}`] : [];
  const target = [...vars, ...installed, ...url];
  const whole = args.map((arg, index) => {
    const [, option = '', value = ''] = /^(--[a-z-]+)=(.*)$/.exec(arg) ?? [];

    return option
      ? `${option}=${printedValue(option, value, cwd)}`
      : printedValue(args[index - 1] ?? '', arg, cwd);
  });

  return shellJoin([
    'sudo',
    ...user,
    ...(target.length > 0 ? ['env', ...target] : []),
    'vespiary',
    ...whole,
  ]);
};

/**
 * What a refusal adds where the daemon of a data directory runs as root, so
 * its owner cannot reach it either.
 *
 * @param {string | undefined} home - The data directory
 * @param {string} who - Its owner
 * @returns {Promise<string>} The note, empty when it does not
 */
const rootDaemonNote = async (home, who) => {
  const socket = home ? createPaths(home).socket : '';
  const info = await lstatOrNull(socket);

  return info?.uid === 0
    ? `. The daemon there runs as root, which it should not: move it with sudo vespiary install service --systemd-system --user ${who} --home ${home}`
    : '';
};

/**
 * The error of a command root must not run on what others than its owner can
 * write: it has no one user to run it as.
 *
 * @param {Entry} found - The entry, which is root's
 * @param {NodeJS.ProcessEnv} env - The environment getent runs in
 * @returns {Promise<Error>} The error to throw
 */
const openRefusal = async ({ path, gid, mode }, env) => {
  const result = await runCommand('getent', ['group', String(gid)], { env });
  const group = result.code === 0 ? result.stdout.split(':')[0] : gid;
  const who = (mode & 0o002) === 0 ? `the group ${group}` : 'everybody';
  // A sticky folder, such as /tmp, is meant to be open.
  const close =
    (mode & 0o1000) === 0
      ? ` If nobody but root should write there: ${shellJoin(['chmod', 'go-w', path])}`
      : '';

  return forbidden(
    `${path} can be changed by ${who}: root does not read or run what another user can change. Run the command as the user the daemon runs as.${close}`
  );
};

/**
 * The error of a command root must not run on another user's files, with the
 * command that runs it as that user.
 *
 * @param {Entry} found - What belongs to whom
 * @param {RootCall} call - The refused command
 * @returns {Promise<Error>} The error to throw
 */
const refusal = async (found, call) => {
  const { path, uid } = found;

  if (uid === 0) {
    return openRefusal(found, call.env);
  }

  const account = await lookupAccount(uid, call.env);
  const who = account?.name ?? `uid ${uid}`;
  const user =
    account && !NO_LOGIN.test(account.shell)
      ? ['-iu', account.name]
      : ['-u', account?.name ?? `#${uid}`, '-H'];
  const note = await rootDaemonNote(call.home, who);

  return forbidden(
    `${path} belongs to ${who}: root does not read or run what another user can change. Run it as ${who}: ${sudoCommand(user, call)}${note}`
  );
};

/**
 * Refuses to go on as root when somebody else can change something on the way
 * to one of the paths.
 *
 * @param {string[]} paths - Absolute paths
 * @param {RootCall} call - The command
 * @returns {Promise<void>}
 */
export const assertRootsOwn = async (paths, call) => {
  for (const path of paths) {
    const found = await othersOnTheWay(path);

    if (found) {
      const error = await refusal(found, call);

      throw error;
    }
  }
};

/**
 * The PATH of everything root starts: the folder of the running Node.js, for
 * the npm beside it, the one of the link to it, and the system's. A folder
 * that is not root's alone is left out, or for the running Node.js itself
 * comes last.
 *
 * @param {NodeJS.ProcessEnv} env - The environment root was given
 * @returns {Promise<string>} The PATH
 */
export const rootPath = async env => {
  const running = process.execPath;
  const link = await stableNodePath(env);
  const dirs = [];

  for (const node of [running, link]) {
    const theirs = await othersOnTheWay(node);

    if (!theirs) {
      dirs.push(dirname(node));
    }
  }

  return [
    ...new Set([...dirs, ...SYSTEM_BIN_DIRS, '/snap/bin', dirname(running)]),
  ].join(delimiter);
};

/**
 * Where root names no daemon and has none of its own, it means the system
 * service: refuses to go on where that is another user's, rather than say that
 * root has none.
 *
 * @param {RootCall} call - The command
 * @returns {Promise<void>}
 */
const assertOwnService = async call => {
  const service = await installedHome('system', call.env);

  if (service) {
    await assertRootsOwn([service], { ...call, home: service, service });
  }
};

/**
 * Refuses to go on where somebody else can change the data directory or config
 * file a command finds, or those that a config of root's own names.
 *
 * @param {{ env: NodeJS.ProcessEnv, home?: string, configFile?: string }}
 * options - The environment, and the data directory or config file named
 * @param {RootCall} call - The command
 * @returns {Promise<string>} The data directory
 */
const assertOwnConfig = async (options, call) => {
  const { initialHome, configFile } = configLocation(options);

  await assertRootsOwn([initialHome, configFile], {
    ...call,
    home: initialHome,
  });

  const { home, socket } = await clientConfig(options);

  await assertRootsOwn([home, socket], { ...call, home });

  return home;
};

/**
 * Refuses a command that talks to a daemon where somebody else decides what it
 * reads or runs: the socket, data directory or config file it uses must be
 * root's alone.
 *
 * @param {string} name - The command
 * @param {Record<string, any>} opts - Its options
 * @param {RootCall} call - The command
 * @returns {Promise<void>}
 */
const assertOwnDaemon = async (name, opts, call) => {
  const { env, cwd } = call;
  const url = opts.url ?? env.VESPIARY_URL;
  const socket = opts.socket || env.VESPIARY_SOCKET;
  const named = Boolean(url || socket);

  if (socket && !url) {
    await assertRootsOwn([resolve(cwd, socket)], call);
  }

  // Doctor checks this machine's home whichever daemon it asks.
  if (named && name !== 'doctor') {
    return;
  }

  const options = {
    env,
    home: opts.home && resolve(cwd, opts.home),
    configFile: opts.config && resolve(cwd, opts.config),
  };
  const home = await assertOwnConfig(options, call);

  if (!named && !options.home && !options.configFile && !pathExistsSync(home)) {
    await assertOwnService(call);
  }
};

/**
 * What an installer writes to, runs or evaluates on root's behalf, so it must
 * be root's own.
 *
 * @param {string} name - The command
 * @param {Record<string, any>} opts - Its options
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {string[]} The paths, some of them empty
 */
const installerPaths = (name, opts, env) => {
  if (name === 'signer setup') {
    return [opts.keyDir ?? SIGNER_DEFAULTS.keyDir];
  }

  const own = [env.HOME || homedir(), env.XDG_BIN_HOME ?? ''];

  if (name === 'init') {
    return [opts.home, opts.config, ...own];
  }

  return OWN_SOFTWARE.has(name) && !opts.print ? [opts.prefix, ...own] : [];
};

/**
 * Takes a temporary folder out of root's environment that somebody else can
 * change, so that the system's is used. In a sticky folder of root's, such as
 * /tmp, nobody can touch what root makes.
 *
 * @param {NodeJS.ProcessEnv} env - The environment, changed in place
 * @returns {Promise<void>}
 */
const dropOthersTemp = async env => {
  for (const name of TEMP_FOLDERS) {
    const theirs = await othersOnTheWay(resolve(env[name] || '/'));

    if (theirs && (theirs.uid !== 0 || (theirs.mode & 0o1000) === 0)) {
      delete env[name];
    }
  }
};

/**
 * Runs before every command. As root, an installer gets a PATH of root's own
 * folders, and any other command is refused where it would read the home,
 * config or socket of another user, or run what that user's daemon names.
 *
 * @param {Command} command - The command about to run
 * @param {{ args: string[], io: Io }} call - Its arguments, and the process
 * streams and environment
 * @returns {Promise<void>}
 */
export const guardRoot = async (command, { args, io }) => {
  if (!isRoot()) {
    return;
  }

  const names = [];

  for (let at = command; at.parent; at = at.parent) {
    names.unshift(at.name());
  }

  const name = names.join(' ');
  const opts = command.opts();
  const { env, cwd } = io;

  if (UNCHANGED.has(name)) {
    return;
  }

  const PATH = await rootPath(env);
  const call = { args, env: { ...env, PATH }, cwd };

  if (!INSTALLERS.has(name) && !ASKS_SERVICE.test(name)) {
    await assertOwnDaemon(name, opts, call);

    return;
  }

  env.PATH = PATH;
  env.NODE_DISABLE_COMPILE_CACHE = '1';
  await dropOthersTemp(env);

  const paths = installerPaths(name, opts, env)
    .filter(Boolean)
    .map(path => resolve(cwd, path));

  await assertRootsOwn(paths, call);
};
