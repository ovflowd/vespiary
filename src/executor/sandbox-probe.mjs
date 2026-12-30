import { constants } from 'node:fs';
import { access, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';

import { minimalEnv, runCommand } from '#core/process.mjs';

import { tempEnv } from './check-environment.mjs';
import {
  COMMAND_PROBE_TIMEOUT_MS,
  SANDBOX_PROBE_STDERR_MAX,
} from './constants.mjs';
import { rebuiltHome } from './review-folders.mjs';
import { freshProcFailure } from './sandbox-hint.mjs';

/** @import { SandboxProbe } from './types.d.ts' */

// A read in the shell itself compares the same process on both sides.
export const PROC_SCRIPT =
  'read -r pid rest < /proc/self/stat && test "$pid" = "$$" || { echo "/proc/self does not match the PID namespace" >&2; exit 1; }';
const PROC_CHECK = ['/bin/sh', '-c', PROC_SCRIPT];

/** @type {boolean | undefined} */
let rebuildsHome;
/** @type {string | undefined} */
let checkedPath;

/**
 * Keep host processes out of /proc and drop mount capabilities. Only the
 * attempt directory is writable on the host. The PID namespace is always new, so
 * nothing in it can signal a process outside and all of it ends with the first
 * one. The new session keeps a signal to its own process group inside as well.
 * The host's procfs would report PIDs outside this namespace.
 *
 * @param {string[]} roots - Private writable directories
 * @param {string[]} argv - Program and arguments
 * @param {{ hidden?: string[], readOnly?: string[], temp?: string }} [options] - Folders to
 * hide and metadata to protect inside writable roots
 * @returns {string[]} Bubblewrap arguments
 */
export const restrictWrites = (
  roots,
  argv,
  { hidden = [], readOnly = [], temp } = {}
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
  '--proc',
  '/proc',
  ...(rebuildsHome && roots.length > 0 ? rebuiltHome(roots[0]) : []),
  ...hidden.flatMap(dir => ['--tmpfs', dir]),
  ...roots.flatMap(root => ['--bind', root, root]),
  // The host's /tmp can be read-only or have an unmapped owner. /dev is
  // private to this namespace. Keep the data on the attempt's filesystem.
  ...(temp
    ? [
        '--bind',
        temp,
        '/dev/vsp',
        ...Object.entries(tempEnv('/dev/vsp')).flatMap(([key, value]) => [
          '--setenv',
          key,
          value,
        ]),
      ]
    : []),
  ...readOnly.flatMap(path => ['--ro-bind', path, path]),
  '--',
  ...argv,
];

/**
 * Folders with sockets of programs that start others for whoever asks: the
 * user's service manager and session bus, the system bus, tmux, the agent
 * launcher, the signer and the daemon. A read-only file system does not stop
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
 * Finds out, once per process, whether this bubblewrap binds a folder below one
 * that this user may enter but not read.
 *
 * @param {string[]} roots - Private writable directories
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<void>}
 */
const detectClosedParents = async (roots, env) => {
  if (rebuildsHome !== undefined && checkedPath === env.PATH) {
    return;
  }
  rebuildsHome = false;
  /** @returns {ReturnType<typeof runCommand>} Result of the namespace check */
  const probe = () =>
    runCommand('bwrap', restrictWrites(roots, PROC_CHECK), {
      env: minimalEnv(env),
      timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
    });
  let result = await probe();
  if (
    result.code !== 0 &&
    /mkdir parents/i.test(result.error ?? result.stderr)
  ) {
    rebuildsHome = true;
    result = await probe();
  }
  if (result.code !== 0) {
    rebuildsHome = undefined;
    const said = result.error ?? result.stderr;
    const requirement = freshProcFailure(said)
      ? 'a fresh /proc matching its PID namespace'
      : 'working bubblewrap isolation';
    throw new Error(`review export requires ${requirement}: ${said}`);
  }
  checkedPath = env.PATH;
};

/**
 * A command wrapped in bubblewrap with only the given directories writable,
 * or unchanged when the sandbox is not wanted.
 *
 * @param {string[]} roots - Private writable directories
 * @param {{ command: string, args: string[] }} invocation - The program and
 * its arguments
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @param {{ enabled?: boolean, hidden?: string[], readOnly?: string[], tempRoot?: string }} [options] - Whether to
 * sandbox at all, and folders that look empty inside
 * @returns {Promise<{ command: string, args: string[] }>} What to run
 */
export const sandboxedCommand = async (
  roots,
  invocation,
  env,
  { enabled = true, hidden, readOnly, tempRoot } = {}
) => {
  if (!enabled) {
    return invocation;
  }

  await detectClosedParents(roots, env);
  let temp;
  if (tempRoot) {
    temp = await mkdtemp(join(tempRoot, 'tmp-'));
  }

  return {
    command: 'bwrap',
    args: restrictWrites(roots, [invocation.command, ...invocation.args], {
      hidden,
      readOnly,
      temp,
    }),
  };
};

/**
 * Runs a Bubblewrap capability check with the current user's privileges.
 *
 * @param {string[]} args - Bubblewrap arguments for the check
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<SandboxProbe>} How bwrap exited, and what it printed
 */
const runProbe = async (args, env) => {
  const result = await runCommand('bwrap', args, {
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

/**
 * Tests the user namespace Codex needs. The command is trusted and requires
 * no procfs in a new PID namespace.
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<SandboxProbe>} The user namespace result
 */
export const probeSandbox = env =>
  runProbe(
    [
      '--die-with-parent',
      '--unshare-user',
      '--ro-bind',
      '/',
      '/',
      '--',
      '/bin/true',
    ],
    env
  );

/**
 * Tests the PID and mount isolation required for untrusted parent reviews.
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<SandboxProbe>} The review sandbox result
 */
export const probeReviewSandbox = env =>
  runProbe(restrictWrites([], PROC_CHECK), env);
