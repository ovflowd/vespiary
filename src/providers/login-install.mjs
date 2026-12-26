import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { INSTALL_TIMEOUT_MS } from '#cli/constants.mjs';
import { which } from '#cli/system.mjs';
import { minimalEnv, npmEnv, runCommand } from '#core/process.mjs';
import { ownCommand } from '#core/umask.mjs';
import { AGENTS, planAgentInstall } from '#providers/install-plan.mjs';

/** @import { Writable } from 'node:stream' */
/** @import { InstallStep } from '#cli/types.d.ts' */

/** @typedef {keyof typeof AGENTS|'gh'|'glab'} Tool */

const python = '/usr/bin/python3';
const supervisor = [
  '-IS',
  fileURLToPath(new URL('./install-supervisor.py', import.meta.url)),
];

/** @type {Promise<boolean> | undefined} */
let support;

/**
 * Check procfs and subreaper support without launching an installer.
 *
 * @returns {Promise<boolean>}
 * Whether this host can supervise an installer process tree.
 */
const probeSupervisor = async () => {
  if (process.platform !== 'linux') {
    return false;
  }
  const result = await runCommand(python, supervisor, {
    env: {},
    timeoutMs: 5000,
  });
  return result.code === 0;
};

/**
 * Probe once for the dashboard. Each launch repeats the kernel checks.
 *
 * @returns {Promise<boolean>}
 * The cached result of the supervisor support probe.
 */
export const canSupervise = () => (support ??= probeSupervisor());

/**
 * @param {string[]} dirs - Directories the daemon must own
 * @param {string[]} targets - Paths that must not exist
 * @returns {Promise<boolean>}
 * Whether all candidate installation paths passed validation.
 */
const safePaths = async (dirs, targets) => {
  try {
    for (const path of [...dirs, ...targets]) {
      const info = await lstat(path).catch(error => {
        if (error.code !== 'ENOENT') {
          throw error;
        }
        return null;
      });
      if (
        info &&
        (targets.includes(path) ||
          !info.isDirectory() ||
          info.uid !== process.getuid?.() ||
          (info.mode & 0o022) !== 0)
      ) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
};

/**
 * Reject symlinks, foreign directories and existing packages even when their
 * executable is absent from PATH.
 * @param {Tool} id - Tool
 * @param {NodeJS.ProcessEnv} env - Daemon environment
 * @returns {Promise<InstallStep | {command: string, args: string[]} | null>}
 * An installer command and arguments, or null when installation is unsafe.
 */
export const localPlan = async (id, env) => {
  const home = env.HOME;
  const supported = await canSupervise();
  if (!home || !isAbsolute(home) || !supported) {
    return null;
  }
  const prefix = join(home, '.local');
  const bin = join(prefix, 'bin');
  if (!env.PATH?.split(delimiter).includes(bin)) {
    return null;
  }
  const dirs = [home, prefix, bin];
  const targets = [join(bin, id)];
  const git = id === 'gh' || id === 'glab';
  if (git) {
    if (!['arm64', 'x64'].includes(process.arch)) {
      return null;
    }
    targets.push(join(bin, `${id}.part`));
  } else {
    const lib = join(prefix, 'lib');
    const modules = join(lib, 'node_modules');
    dirs.push(lib, modules);
    const pkg = AGENTS[id].npm;
    if (pkg.includes('/')) {
      dirs.push(join(modules, pkg.split('/')[0] ?? ''));
    }
    targets.push(join(modules, pkg));
  }
  const safe = await safePaths(dirs, targets);
  if (!safe) {
    return null;
  }
  if (git) {
    return {
      command: process.execPath,
      args: [
        fileURLToPath(new URL('./install-release.mjs', import.meta.url)),
        id,
      ],
    };
  }
  const npm = await which('npm', env);
  if (!npm) {
    return null;
  }
  const [step] = planAgentInstall([{ name: id, version: 'latest' }], {
    method: 'npm',
    prefix,
    env,
  });
  return step ?? null;
};

/**
 * Discard vendor output at the pipe boundary. Only the exit status is trusted.
 * @param {{command:string,args:string[]}} plan - Local installation
 * @param {NodeJS.ProcessEnv} env - Daemon environment
 * @param {AbortSignal} signal - Client cancellation
 * @param {number} [timeoutMs] - Runtime bound
 * @returns {Promise<string>}
 * The normalized installer outcome, including cancellation or timeout.
 */
export const runInstaller = async (
  plan,
  env,
  signal,
  timeoutMs = INSTALL_TIMEOUT_MS
) => {
  const supported = await canSupervise();
  if (!supported) {
    return 'unsupported';
  }
  if (signal.aborted) {
    return 'cancelled';
  }
  const child = spawn(
    ...ownCommand(python, [...supervisor, plan.command, ...plan.args]),
    {
      env: npmEnv(minimalEnv(env)),
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    }
  );
  const { promise, resolve } = /** @type {PromiseWithResolvers<string>} */ (
    Promise.withResolvers()
  );
  let report = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    report += chunk;
  });
  child.once('error', () => resolve('failed'));
  child.once('close', code => {
    if (report && report !== 'starting\nempty\n') {
      // The supervisor died after launch. Releasing the node lock without
      // proof of ECHILD would allow an update to race a surviving installer.
      process.emitWarning(
        'Lost installer supervision. Node updates remain locked.'
      );
      return;
    }
    resolve(code === 0 && report ? 'success' : 'failed');
  });
  /**
   * Signal cancellation without killing the subreaper itself.
   *
   * @returns {Writable}
   * The input stream after requesting a supervised cancellation.
   */
  const cancel = () => child.stdin.end();
  const deadline = AbortSignal.timeout(timeoutMs);
  const stop = AbortSignal.any([signal, deadline]);
  stop.addEventListener('abort', cancel, { once: true });
  const outcome = await promise;
  stop.removeEventListener('abort', cancel);
  if (!stop.aborted) {
    return outcome;
  }
  return signal.aborted ? 'cancelled' : 'timeout';
};
