import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import { minimalEnv, runCommand } from '#core/process.mjs';

import {
  COMMAND_PROBE_TIMEOUT_MS,
  SANDBOX_PROBE_STDERR_MAX,
} from './constants.mjs';
import { rebuiltHome } from './review-folders.mjs';

/** @import { SandboxProbe } from './types.d.ts' */

/** @type {'mount' | 'shared' | undefined} */
let detectedProcMode;

/** @type {boolean | undefined} */
let rebuildsHome;

/**
 * Keep host processes out of /proc and drop mount capabilities. Only the
 * attempt directory is writable on the host. The PID namespace is always new, so
 * nothing in it can signal a process outside and all of it ends with the first
 * one. The new session keeps a signal to its own process group inside as well. Mounting a fresh /proc for it (`mount`) is not allowed under some
 * sandboxes, systemd's ProtectKernelTunables= and CI runners among them. There
 * the /proc of the host stays, read-only (`shared`): /proc/self is right, but
 * the other entries go by the numbers outside.
 *
 * @param {string[]} roots - Private writable directories
 * @param {string[]} argv - Program and arguments
 * @param {'mount' | 'shared'} [mode] - How /proc is provided
 * @param {{ hidden?: string[], readOnly?: string[], path?: string }} [options]
 * - Folders to hide, metadata to protect inside writable roots, and the PATH of
 * the program
 * @returns {string[]} Bubblewrap arguments
 */
export const restrictWrites = (
  roots,
  argv,
  mode = detectedProcMode ?? 'mount',
  { hidden = [], readOnly = [], path = '' } = {}
) => [
  '--die-with-parent',
  '--unshare-user',
  '--unshare-pid',
  '--new-session',
  '--cap-drop',
  'ALL',
  '--ro-bind',
  '/',
  '/',
  '--dev',
  '/dev',
  ...(mode === 'mount' ? ['--proc', '/proc'] : ['--ro-bind', '/proc', '/proc']),
  ...(rebuildsHome && roots.length > 0
    ? rebuiltHome(roots[0], [argv[0] ?? '', ...path.split(delimiter)])
    : []),
  ...hidden.flatMap(dir => ['--tmpfs', dir]),
  ...roots.flatMap(root => ['--bind', root, root]),
  ...readOnly.flatMap(each => ['--ro-bind', each, each]),
  '--',
  ...argv,
];

/**
 * Folders with sockets of programs that start others for whoever asks: the
 * user's service manager and session bus, the system bus, tmux, the agent
 * launcher, the signer, PostgreSQL and the daemon. A read-only file system does not stop
 * anybody from connecting to one.
 *
 * @param {string} run - The folder of the daemon's own socket
 * @param {NodeJS.ProcessEnv} env - Where the user's own ones can be
 * @returns {Promise<string[]>} Those this user can enter
 */
export const socketFolders = async (run, env) => {
  const found = [];
  for (const dir of [
    // The whole folder, as a service manager can start while the review runs.
    '/run/user',
    '/run/dbus',
    '/run/vespiary-agent',
    // The machine's PostgreSQL, and in a container the file with the password
    // of the database.
    '/run/postgresql',
    '/run/vespiary-db',
    '/run/vespiary-signer',
    join(env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid?.()}`),
    run,
  ]) {
    try {
      await access(dir, constants.X_OK);
      found.push(dir);
    } catch {
      // Not there, or already closed to this user.
    }
  }

  return found;
};

/**
 * Finds out how this host lets bubblewrap provide /proc, once per process:
 * a fresh mount where it is allowed, the read-only /proc of the host where
 * mounting it is refused.
 *
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<'mount' | 'shared'>} The mode that worked, or `mount`
 */
export const detectProcMode = async env => {
  if (detectedProcMode) {
    return detectedProcMode;
  }

  for (const mode of /** @type {const} */ (['mount', 'shared'])) {
    const result = await runCommand(
      'bwrap',
      restrictWrites([], ['true'], mode),
      { env: minimalEnv(env), timeoutMs: COMMAND_PROBE_TIMEOUT_MS }
    );
    if (result.code === 0) {
      detectedProcMode = mode;

      return mode;
    }

    if (!/mount proc/i.test(result.error ?? result.stderr)) {
      break;
    }
  }

  return 'mount';
};

/**
 * Finds out, once per process, whether this bubblewrap binds a folder below one
 * that this user may enter but not read.
 *
 * @param {string[]} roots - Private writable directories
 * @param {'mount' | 'shared'} mode - How /proc is provided
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<void>}
 */
const detectClosedParents = async (roots, mode, env) => {
  if (rebuildsHome !== undefined || roots.length === 0) {
    return;
  }
  const { code, error, stderr } = await runCommand(
    'bwrap',
    restrictWrites(roots, ['true'], mode),
    { env: minimalEnv(env), timeoutMs: COMMAND_PROBE_TIMEOUT_MS }
  );
  const refused = /mkdir parents/i.test(error ?? stderr);
  if (code === 0 || refused) {
    rebuildsHome = refused;
  }
};

/**
 * A command wrapped in bubblewrap with only the given directories writable,
 * or unchanged when the sandbox is not wanted.
 *
 * @param {string[]} roots - Private writable directories
 * @param {{ command: string, args: string[] }} invocation - The program and
 * its arguments
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @param {{ enabled?: boolean, hidden?: string[], readOnly?: string[] }} [options] - Whether to
 * sandbox at all, and folders that look empty inside
 * @returns {Promise<{ command: string, args: string[] }>} What to run
 */
export const sandboxedCommand = async (
  roots,
  invocation,
  env,
  { enabled = true, hidden, readOnly } = {}
) => {
  if (!enabled) {
    return invocation;
  }

  const mode = await detectProcMode(env);
  await detectClosedParents(roots, mode, env);

  return {
    command: 'bwrap',
    args: restrictWrites(
      roots,
      [invocation.command, ...invocation.args],
      mode,
      { hidden, readOnly, path: env.PATH }
    ),
  };
};

/**
 * Runs bubblewrap, Codex's sandbox, as the current user, to see whether it can
 * create a user namespace here.
 *
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<SandboxProbe>} How bwrap exited, and what it printed
 */
export const probeSandbox = async env => {
  const mode = await detectProcMode(env);
  const result = await runCommand('bwrap', restrictWrites([], ['true'], mode), {
    env: minimalEnv(env),
    timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
  });

  return {
    code: result.code,
    errorCode: result.errorCode ?? null,
    stderr: (result.error ?? result.stderr)
      .trim()
      .slice(0, SANDBOX_PROBE_STDERR_MAX),
  };
};
