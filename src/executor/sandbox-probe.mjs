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
/** @typedef {'mount' | 'empty'} ProcMode */
/** @typedef {{ proc: ProcMode, rebuildHome: boolean }} MountLayout */

// A read in the shell itself compares the same process on both sides.
export const PROC_SCRIPT =
  'read -r pid rest < /proc/self/stat && test "$pid" = "$$" || { echo "/proc/self does not match the PID namespace" >&2; exit 1; }';
const PROC_CHECK = ['/bin/sh', '-c', PROC_SCRIPT];

export const EMPTY_REVIEW_PROC =
  'parent reviews have an empty /proc; Codex needs /proc/self/exe to start';

const EMPTY_PROC_CHECK = [
  '/bin/sh',
  '-c',
  'test -d /proc && test ! -e /proc/self && test ! -e /proc/1',
];

/**
 * @param {Awaited<ReturnType<typeof runCommand>>} result - Namespace probe
 * @returns {boolean} Whether Bubblewrap specifically failed to mount procfs
 */
const procMountDenied = result =>
  result.code !== 0 && /mount proc\b/i.test(result.error ?? result.stderr);

/** @type {(MountLayout & { path: string | undefined }) | undefined} */
let checkedIsolation;

/**
 * Keep host processes out of /proc and drop mount capabilities. Only the
 * attempt directory is writable on the host. The PID namespace is always new, so
 * nothing in it can signal a process outside and all of it ends with the first
 * one. The new session keeps a signal to its own process group inside as well.
 * Cover the host procfs even if the kernel refuses a fresh procfs mount.
 *
 * @param {string[]} roots - Private writable directories
 * @param {string[]} argv - Program and arguments
 * @param {Partial<MountLayout> & { hidden?: string[], readOnly?: string[], temp?: string }} [options] - Mount layout and metadata to protect
 * @returns {string[]} Bubblewrap arguments
 */
export const restrictWrites = (
  roots,
  argv,
  { hidden = [], readOnly = [], temp, proc = 'mount', rebuildHome = false } = {}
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
  ...(proc === 'mount'
    ? ['--proc', '/proc']
    : ['--tmpfs', '/proc', '--remount-ro', '/proc']),
  ...(rebuildHome && roots.length > 0 ? rebuiltHome(roots[0]) : []),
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
 * Probes the complete review mount layout. Systemd's protected procfs mounts
 * can prevent a new procfs mount. Cover /proc with an empty private mount in
 * that case. An unexpected PID view is an isolation failure.
 *
 * @param {string[]} roots - Private writable directories
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<MountLayout & { result: Awaited<ReturnType<typeof runCommand>> }>} The attempted layout and result
 */
const probeIsolation = async (roots, env) => {
  /** @type {ProcMode} */
  let proc = 'mount';
  let rebuildHome = false;
  /** @returns {ReturnType<typeof runCommand>} Result of the namespace check */
  const probe = () =>
    runCommand(
      'bwrap',
      restrictWrites(roots, proc === 'mount' ? PROC_CHECK : EMPTY_PROC_CHECK, {
        proc,
        rebuildHome,
      }),
      { env: minimalEnv(env), timeoutMs: COMMAND_PROBE_TIMEOUT_MS }
    );
  let result = await probe();
  if (procMountDenied(result)) {
    proc = 'empty';
    result = await probe();
  }
  if (
    roots.length > 0 &&
    result.code !== 0 &&
    /mkdir parents/i.test(result.error ?? result.stderr)
  ) {
    rebuildHome = true;
    result = await probe();
  }
  return { proc, rebuildHome, result };
};

/**
 * Selects a verified review mount layout for commands that bind private roots.
 * @param {string[]} roots - Private writable directories
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<MountLayout>} The verified mount layout
 */
const detectClosedParents = async (roots, env) => {
  if (checkedIsolation && checkedIsolation.path === env.PATH) {
    return checkedIsolation;
  }
  const { proc, rebuildHome, result } = await probeIsolation(roots, env);
  if (result.code !== 0) {
    const said = result.error ?? result.stderr;
    const requirement = freshProcFailure(said)
      ? 'a fresh /proc matching its PID namespace'
      : 'working bubblewrap isolation';
    throw new Error(`review export requires ${requirement}: ${said}`);
  }
  checkedIsolation = { path: env.PATH, proc, rebuildHome };
  return checkedIsolation;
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

  const { proc, rebuildHome } = await detectClosedParents(roots, env);
  let temp;
  if (tempRoot) {
    temp = await mkdtemp(join(tempRoot, 'tmp-'));
  }

  return {
    command: 'bwrap',
    args: restrictWrites(roots, [invocation.command, ...invocation.args], {
      proc,
      rebuildHome,
      hidden,
      readOnly,
      temp,
    }),
  };
};

/**
 * Bounds the diagnostic returned over the launcher socket.
 * @param {Awaited<ReturnType<typeof runCommand>>} result - Bubblewrap result
 * @returns {SandboxProbe} How bwrap exited, and what it printed
 */
const describeProbe = result => ({
  code: result.code,
  errorCode: result.errorCode ?? null,
  stderr: (result.error ?? result.stderr)
    .trim()
    .slice(0, SANDBOX_PROBE_STDERR_MAX),
});

/**
 * Tests the user namespace Codex needs. The command is trusted and requires
 * no procfs in a new PID namespace.
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<SandboxProbe>} The user namespace result
 */
export const probeSandbox = async env => {
  const result = await runCommand(
    'bwrap',
    [
      '--die-with-parent',
      '--unshare-user',
      '--ro-bind',
      '/',
      '/',
      '--',
      '/bin/true',
    ],
    { env: minimalEnv(env), timeoutMs: COMMAND_PROBE_TIMEOUT_MS }
  );
  return describeProbe(result);
};

/**
 * Tests the PID and mount isolation required for untrusted parent reviews.
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<SandboxProbe>} The review sandbox result
 */
export const probeReviewSandbox = async env => {
  const { proc, result } = await probeIsolation([], env);
  const probe = describeProbe(result);
  if (proc === 'empty' && probe.code === 0) {
    // Keep reporting successful isolation to callers that only test the code.
    // Older launchers and clients share this same reply shape.
    probe.stderr = EMPTY_REVIEW_PROC;
  }
  return probe;
};

/**
 * Builds the proc arguments shared by the hook probe and the hook itself.
 * @param {ProcMode} proc - Hook proc layout
 * @returns {string[]} Bubblewrap arguments
 */
export const hookProcArgs = proc =>
  proc === 'mount' ? ['--proc', '/proc'] : ['--dir', '/proc'];

/**
 * Selects proc within the hook's minimal filesystem. If neither layout works,
 * the hook sandbox tries fresh procfs and reports its own error.
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @param {string[]} sandbox - The hook filesystem and namespace arguments
 * @returns {Promise<ProcMode>} How to provide /proc in the hook sandbox
 */
export const detectProcMode = async (env, sandbox) => {
  /**
   * @param {ProcMode} proc - Layout to test
   * @returns {ReturnType<typeof runCommand>} Result of the hook namespace check
   */
  const probeHookLayout = proc =>
    runCommand(
      'bwrap',
      [
        ...sandbox,
        ...hookProcArgs(proc),
        '--',
        ...(proc === 'mount' ? PROC_CHECK : EMPTY_PROC_CHECK),
      ],
      { env: minimalEnv(env), timeoutMs: COMMAND_PROBE_TIMEOUT_MS }
    );
  const mounted = await probeHookLayout('mount');
  if (procMountDenied(mounted)) {
    const empty = await probeHookLayout('empty');
    if (empty.code === 0) {
      return 'empty';
    }
  }
  return 'mount';
};
