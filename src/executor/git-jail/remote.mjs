/**
 * How a Git command in the jail reaches its remote. No login is ever a
 * file in there. An HTTPS login is a variable of that one
 * command. For SSH, `ssh` itself runs outside with the login, and Git gets only
 * its input and output.
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { conflict, unavailable } from '#core/errors.mjs';
import { pathExists } from '#core/fs.mjs';
import { commandFailure, exitStatus, runCommand } from '#core/process.mjs';
import { shellQuote } from '#core/shell.mjs';
import { parseJsonOrNull } from '#core/text.mjs';
import { ownCommand } from '#core/umask.mjs';
import {
  ASKPASS_PASSWORD_ENV,
  ASKPASS_USER_ENV,
  GIT_DIR,
} from '#git/constants.mjs';

import { COMMAND_PROBE_TIMEOUT_MS } from './constants.mjs';
import { outsideHomes } from './git-jail-fixed.mjs';
import { networkNeeds } from './git-jail-network.mjs';
import { outside, userSettings } from './git-jail-user.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { GitConfigPair, JailRemote } from './types.d.ts' */

/** Answers Git from the variables of the same command. */
const HELPER = `!f() { test "$1" = get && printf 'username=%s\\npassword=%s\\n' "$${ASKPASS_USER_ENV}" "$${ASKPASS_PASSWORD_ENV}"; }; f`;

/** What `git-lfs-authenticate` answers. */
const LFS_LOGIN = z.object({
  href: z.url({ protocol: /^https?$/ }),
  header: z
    .record(z.string().regex(/^[\w-]+$/), z.string().regex(/^[^\r\n]*$/))
    .default({}),
});

/** Asking the user's own credential helper can reach a host. */
const LOGIN_TIMEOUT_MS = 30_000;

/** One command can connect more than once, to follow tags for example. */
const CONNECTIONS = '1 2 3 4 5 6 7 8';

/** The most that is kept of what `ssh` prints. */
const SAID_MAX = 65_536;

/** Commands of a repository whose settings the daemon gives in the arguments. */
const NAMED_IN_SETTINGS = new Set(['fetch', 'lfs']);

/**
 * The remote's URL in the arguments of a command that uses one.
 *
 * @param {string} command - The git command
 * @param {string[]} args - All its arguments
 * @returns {string} The URL
 */
export const remoteUrl = (command, args) => {
  const key = 'remote.origin.url=';
  const inSettings = NAMED_IN_SETTINGS.has(command);
  const url = inSettings
    ? args.find(arg => arg.startsWith(key))?.slice(key.length)
    : args[args.indexOf('--') + 1];
  if (!url || (!inSettings && !args.includes('--'))) {
    throw new Error(`git ${command} was started without naming its remote`);
  }
  return url;
};

/**
 * The login the daemon's user has for a host by itself, from its own credential
 * helper. That runs outside, where no job's files are.
 *
 * @param {string} url - The remote
 * @param {Record<string, string>} env - The command's environment
 * @returns {Promise<Record<string, string>>} The variables with the login, none
 * without one
 */
const ownLogin = async (url, env) => {
  const { code, stdout } = await runCommand('git', ['credential', 'fill'], {
    cwd: '/',
    env: outside(env),
    input: `url=${url}\n\n`,
    timeoutMs: LOGIN_TIMEOUT_MS,
  });
  const username = /^username=(.*)$/m.exec(stdout)?.[1];
  const password = /^password=(.*)$/m.exec(stdout)?.[1];
  return code === 0 && username !== undefined && password
    ? { [ASKPASS_USER_ENV]: username, [ASKPASS_PASSWORD_ENV]: password }
    : {};
};

/**
 * @param {string} url - An http or https remote
 * @param {{ copies: string, env: Record<string, string>, given: GitConfigPair[] }} input
 * - A closed folder for copies, the command's environment and its settings
 * @param {boolean} [needsLogin] - Whether to look for the login of the user
 * @returns {Promise<JailRemote>} The login and what trusting the host takes
 */
const httpRemote = async (url, { copies, env, given }, needsLogin = true) => {
  const user = await userSettings(env, 'network');
  const network = await networkNeeds(env, copies, user);

  let pairs = given.map(([key, value]) =>
    /^credential\..*helper$/.test(key) && value ? [key, HELPER] : [key, value]
  );
  let login = Object.fromEntries(
    [ASKPASS_USER_ENV, ASKPASS_PASSWORD_ENV]
      .filter(name => env[name] !== undefined)
      .map(name => [name, env[name]])
  );
  if (needsLogin && !login[ASKPASS_PASSWORD_ENV]) {
    login = await ownLogin(url, env);
    pairs = [
      ...pairs.filter(([key]) => !key.startsWith('credential.')),
      ['credential.helper', ''],
      ...(login[ASKPASS_PASSWORD_ENV]
        ? [[`credential.${new URL(url).origin}.helper`, HELPER]]
        : []),
    ];
  }
  return {
    env: { ...network.env, ...login },
    pairs: /** @type {GitConfigPair[]} */ ([...network.pairs, ...pairs]),
    place: { network: true, read: network.read },
    missing: network.missing,
  };
};

/**
 * @param {string} url - A path or file URL
 * @param {{ homes: Paths[], command: string, env: Record<string, string>, given: GitConfigPair[] }} input
 * - The homes, the command and its settings
 * @returns {Promise<JailRemote>} The repository's folder
 */
const folderRemote = async (url, { homes, command, env, given }) => {
  const path = url.startsWith('/')
    ? url
    : decodeURIComponent(url.slice('file://'.length));
  const user = await userSettings(env, 'network');
  /** @type {Partial<import('./types.d.ts').JailPlace>} */
  const place = {};
  for (const folder of [path, `${path}.git`]) {
    const found = await pathExists(folder);
    if (found) {
      const real = await realpath(folder);
      outsideHomes(homes, real);
      place[command === 'push' ? 'own' : 'read'] = [folder];
      break;
    }
  }
  const safe = user
    .filter(([key]) => key === 'safe.directory')
    .map(([, value]) => `\tdirectory = ${JSON.stringify(value)}\n`);
  return {
    // Git starts the other side without the settings of this one.
    env: safe.length > 0 ? { JAIL_CONFIG: `[safe]\n${safe.join('')}` } : {},
    pairs: [
      ...user,
      ...given.filter(([key]) => !key.startsWith('credential.')),
    ],
    place,
  };
};

/**
 * Splits an SSH remote as Git does.
 *
 * @param {string} url - The remote
 * @returns {{ host: string, port?: string, path: string }} Where it leads
 */
export const sshTarget = url => {
  const long =
    /^(?:git\+)?ssh(?:\+git)?:\/\/((?:[^/@]*@)?(?:\[[^\]/]+\]|[^/:]+))(?::(\d+))?(\/.*)$/i.exec(
      url
    );
  const short =
    /^((?:[^/@:]*@)?)\[([^\]/]+?)(?::(\d+))?\]:(.+)$/.exec(url) ??
    /^((?:[^/@:]*@)?)([^/:]+)():(.+)$/.exec(url);
  let target;
  if (long) {
    const [, host, port, path] = long;
    target = {
      host: decodeURIComponent(host).replace(/\[([^\]]+)\]$/, '$1'),
      port,
      path: decodeURIComponent(path).replace(/^\/~/, '~'),
    };
  } else if (short && !url.includes('://')) {
    const [, user, name, port, path] = short;
    target = { host: user + name, port: port || undefined, path };
  }
  if (!target || target.host.startsWith('-') || target.path.startsWith('-')) {
    throw conflict('unsupported SSH address');
  }
  return target;
};

/**
 * The command that starts `ssh`, as Git would choose it.
 *
 * @param {Record<string, string>} env - The command's environment
 * @returns {Promise<string>} A shell command
 */
const sshCommand = async env => {
  if (env.GIT_SSH_COMMAND) {
    return env.GIT_SSH_COMMAND;
  }
  const { code, stdout } = await runCommand(
    'git',
    ['config', '--get', 'core.sshCommand'],
    { cwd: '/', env: outside(env), timeoutMs: COMMAND_PROBE_TIMEOUT_MS }
  );
  return code === 0 && stdout.trim()
    ? stdout.trim()
    : shellQuote(env.GIT_SSH || 'ssh');
};

/**
 * Makes the named pipes that join `ssh` and the jail.
 *
 * @param {string} home - Vespiary's home
 * @returns {Promise<string>} Their folder
 */
const makePipes = async home => {
  const parent = join(home, GIT_DIR);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(parent, 'ssh-'));
  const pipes = CONNECTIONS.split(' ').flatMap(n => [
    join(dir, `${n}.in`),
    join(dir, `${n}.out`),
  ]);
  const made = await runCommand('mkfifo', ['-m', '600', ...pipes]);
  if (made.code !== 0) {
    await rm(dir, { recursive: true, force: true });
    throw unavailable(`could not reach the Git host: ${commandFailure(made)}`);
  }
  return dir;
};

/**
 * What Git starts for `ssh` in the jail: it takes the next connection and passes
 * the bytes on. It ends once the host has nothing more to say, as `ssh` does.
 *
 * @param {string} dir - The folder of the pipes
 * @returns {string} A shell command
 */
const jailedSsh = dir => {
  const at = shellQuote(dir);
  const next = `for n in ${CONNECTIONS} 0; do mkdir ${at}/$n 2>/dev/null && break; done; test $n != 0 || exit 1`;
  return `f() { ${next}; exec 3<&0; cat <&3 >${at}/$n.in & cat <${at}/$n.out; kill $! 2>/dev/null || true; }; f`;
};

/**
 * Starts `ssh` for as many connections as a command makes.
 *
 * @param {string} dir - The folder of the pipes
 * @param {string} ssh - The shell command that starts it
 * @param {{ args: string[], env: Record<string, string> }} options - Its
 * arguments and environment
 * @returns {{ said: () => string, close: () => Promise<void> }} What it printed,
 * and how to end it
 */
const serveSsh = (dir, ssh, { args, env }) => {
  const at = shellQuote(dir);
  const script = `for n in ${CONNECTIONS}; do (${ssh} "$@") <${at}/$n.in >${at}/$n.out; done`;
  const line = ownCommand('/bin/sh', ['-c', script, 'ssh', ...args]);
  const child = spawn(...line, {
    cwd: '/',
    detached: true,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const ended = exitStatus(child, () => {});
  let said = '';
  child.stderr.setEncoding('utf8').on('data', text => {
    said = (said + text).slice(-SAID_MAX);
  });

  return {
    /** @returns {string} What it printed */
    said: () => said,
    /** Ends it and removes the pipes. */
    async close() {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          // It has ended by itself.
        }
      }
      await ended;
      await rm(dir, { recursive: true, force: true });
    },
  };
};

/**
 * Runs `ssh` outside the jail. Named pipes in a folder of the daemon join the
 * two. The daemon names the host, the program there and the repository, not the
 * jail.
 *
 * @param {string} url - The remote
 * @param {{ home: string, command: string, env: Record<string, string>, given: GitConfigPair[] }} input
 * - Vespiary's home, the command and its settings
 * @returns {Promise<JailRemote>} The jail's end of the connection
 */
const sshRemote = async (url, { home, command, env, given }) => {
  const { host, port, path } = sshTarget(url);
  const push = command === 'push';
  const service = push ? 'git-receive-pack' : 'git-upload-pack';
  const ssh = await sshCommand(env);
  const dir = await makePipes(home);
  const { said, close } = serveSsh(dir, ssh, {
    args: [
      '-o',
      'SendEnv=GIT_PROTOCOL',
      ...(port ? ['-p', port] : []),
      host,
      `${service} '${path.replaceAll(/['!]/g, String.raw`'\$&'`)}'`,
    ],
    env: { ...env, ...(push ? {} : { GIT_PROTOCOL: 'version=2' }) },
  });

  return {
    env: {
      GIT_SSH_VARIANT: 'ssh',
      GIT_SSH_COMMAND: jailedSsh(dir),
    },
    pairs: given.filter(([key]) => !key.startsWith('credential.')),
    place: { own: [dir] },
    said,
    close,
  };
};

/**
 * Git LFS uses HTTPS also for a project with an SSH address: the host names the
 * address and gives a login for it over SSH. That runs outside with the key.
 *
 * @param {string} url - The remote
 * @param {Parameters<typeof httpRemote>[1]} input - As for an http remote
 * @returns {Promise<JailRemote>} The host's answer
 */
const lfsOverSsh = async (url, input) => {
  const { env } = input;
  const { host, port, path } = sshTarget(url);
  const ssh = await sshCommand(env);
  const quoted = path.replaceAll(/['!]/g, String.raw`'\$&'`);
  const asked = await runCommand(
    '/bin/sh',
    [
      '-c',
      `${ssh} "$@"`,
      'ssh',
      ...(port ? ['-p', port] : []),
      host,
      `git-lfs-authenticate '${quoted}' download`,
    ],
    { cwd: '/', env, timeoutMs: LOGIN_TIMEOUT_MS }
  );
  const answer = LFS_LOGIN.safeParse(parseJsonOrNull(asked.stdout));
  if (asked.code !== 0 || !answer.success) {
    throw unavailable(
      `the host gave no login for Git LFS: ${asked.code === 0 ? 'its answer is not valid' : commandFailure(asked)}`
    );
  }
  const { href, header } = answer.data;
  const remote = await httpRemote(href, input, false);
  return {
    ...remote,
    pairs: [
      ...remote.pairs,
      ['lfs.url', href],
      ...Object.entries(header).map(
        ([name, value]) =>
          /** @type {GitConfigPair} */ ([
            `http.${href}.extraHeader`,
            `${name}: ${value}`,
          ])
      ),
    ],
  };
};

/**
 * Prepares the remote of a command that uses one.
 *
 * @param {Paths[]} homes - The homes, the command's own first
 * @param {string} command - `clone`, `fetch`, `push` or `ls-remote`
 * @param {string[]} args - All its arguments
 * @param {{ env: Record<string, string>, given: GitConfigPair[] }} options - Its
 * environment and the settings in it
 * @returns {Promise<JailRemote>} What the jail needs for it
 */
export const openRemote = async (homes, command, args, { env, given }) => {
  const named = remoteUrl(command, args);
  const asked = await runCommand(
    'git',
    ['ls-remote', '--get-url', '--', named],
    {
      cwd: '/',
      env: outside(env),
      timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
    }
  );
  if (asked.code !== 0) {
    throw unavailable(`could not read the remote: ${commandFailure(asked)}`);
  }
  const url = asked.stdout.replace(/\n$/, '');
  const copies = join(homes[0].home, GIT_DIR);
  if (/^https?:\/\//i.test(url)) {
    const input = { copies, env, given };
    const { missing, ...remote } = await httpRemote(url, input);
    // What these two print is taken for the host's answer (`refusal` in git.mjs).
    return command === 'push' || command === 'ls-remote'
      ? remote
      : { ...remote, missing };
  }
  if (/^(\/|file:\/\/)/i.test(url)) {
    const remote = await folderRemote(url, { homes, command, env, given });
    return remote;
  }
  if (/^git:\/\//i.test(url)) {
    return {
      env: {},
      pairs: given.filter(([key]) => !key.startsWith('credential.')),
      place: { network: true },
    };
  }
  if (command === 'lfs') {
    const remote = await lfsOverSsh(url, { copies, env, given });
    return remote;
  }
  const remote = await sshRemote(url, {
    home: homes[0].home,
    command,
    env,
    given,
  });
  return remote;
};
