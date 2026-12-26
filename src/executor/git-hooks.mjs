import { realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { REAL_COMMITS_ENV } from '#core/constants.mjs';
import { runCommand } from '#core/process.mjs';

import { COMMAND_PROBE_TIMEOUT_MS } from './constants.mjs';
import { gitConfigEnv } from './git.mjs';

/** @import {FileHandle} from 'node:fs/promises' */
/** @import {ChildExit, LaunchSpec, Supervisor} from './types.d.ts' */

const network = [
  '--share-net',
  '--ro-bind-try',
  '/etc/resolv.conf',
  '/etc/resolv.conf',
  '--ro-bind-try',
  '/etc/ssl/certs',
  '/etc/ssl/certs',
];

const baseSandbox = [
  '--die-with-parent',
  '--new-session',
  '--unshare-all',
  '--ro-bind',
  '/usr',
  '/usr',
  ...['/lib', '/lib64', '/bin', '/sbin'].flatMap(dir => [
    '--ro-bind-try',
    dir,
    dir,
  ]),
  '--dev',
  '/dev',
  '--tmpfs',
  '/tmp',
  '--dir',
  '/run/home',
  '--dir',
  '/run/scratch',
];

/**
 * Probe with a fixed command before any hook runs. Some outer sandboxes
 * permit a private PID namespace but deny mounting its procfs. Leave /proc
 * empty there. Never bind the host's /proc or replay a hook on failure.
 * @param {typeof runCommand} [run] - Probe runner
 * @returns {Promise<string[]>} Bubblewrap arguments for the hook
 */
export async function hookSandboxArgs(run = runCommand) {
  const sandbox = [...baseSandbox, '--proc', '/proc'];
  const probe = await run(
    '/usr/bin/bwrap',
    [...sandbox, '--', '/usr/bin/true'],
    {
      env: {},
      cwd: '/',
      timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
    }
  );
  return probe.code === 1 && /Can't mount proc on \/proc:/i.test(probe.stderr)
    ? [...baseSandbox, '--dir', '/proc']
    : sandbox;
}

// A wrapper may run the hooks again after a repair. Keep only the fixed
// arguments here, never a worktree path or a network permission.
/** @type {Promise<string[]> | undefined} */
let profileArgs;

/** Mount only the toolchain, worktree and read-only Git data.
 * @param {LaunchSpec} spec - Daemon-selected paths
 * @param {string|undefined} path - Executable search path
 * @returns {Promise<{ sandbox: string[]; root: string; env: { GIT_NO_REPLACE_OBJECTS: '1'; GIT_GRAFT_FILE: '/dev/null/none'; PATH: string; HOME: string; TMPDIR: string; CI: string; GIT_CONFIG_NOSYSTEM: string; GIT_TERMINAL_PROMPT: string; }; } | null>}
 * Null when the hook context cannot be sandboxed.
 */
const hookSandbox = async (spec, path) => {
  const { root, commonDir } = spec.hookWorkspace ?? {
    root: spec.cwd,
    commonDir: null,
  };
  profileArgs ??= hookSandboxArgs();
  const base = await profileArgs;
  const actualRoot = await realpath(root).catch(() => null);
  let actualCommon = null;
  if (commonDir) {
    actualCommon = await realpath(commonDir).catch(() => null);
  }
  if (actualRoot !== root || actualCommon !== commonDir) {
    return null;
  }
  const sandbox = [...base, '--bind', root, root];
  if (commonDir) {
    sandbox.push(
      '--ro-bind',
      commonDir,
      commonDir,
      '--ro-bind',
      '/dev/null',
      join(commonDir, 'config')
    );
  }

  const env = {
    PATH: path ?? '/usr/bin:/bin',
    HOME: '/run/home',
    TMPDIR: '/run/scratch',
    CI: 'true',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...REAL_COMMITS_ENV,
    ...gitConfigEnv([
      ['safe.directory', root],
      ['credential.helper', ''],
      [
        'core.hooksPath',
        spec.hookWorkspace?.hooksPath ??
          join(commonDir ?? join(root, '.git'), 'hooks'),
      ],
    ]),
  };
  return { sandbox, root, env };
};

/** @param {ChildExit} exit - How a hook ended
 * @returns {string|null} What went wrong, if anything */
const describeEnd = ({ code, signal, spawnError }) =>
  code === 0 ? null : (spawnError ?? signal ?? `exit code ${code}`);

/**
 * Run in the isolated wrapper before the daemon acquires push credentials.
 * @param {LaunchSpec} spec - Validated job launch
 * @param {Pick<Supervisor,'run'|'kill'|'reason'>} supervisor - Job process group
 * @param {FileHandle} log - Job stderr
 * @param {NodeJS.ProcessEnv} environment - Agent environment
 * @returns {Promise<string|null>} Blocking error
 */
export const runGitHooks = async (spec, supervisor, log, environment) => {
  if (!spec.prePush?.length) {
    return null;
  }
  if (!spec.shared) {
    return 'Git hooks require an isolated agent user';
  }
  const profile = await hookSandbox(spec, environment.PATH);
  if (!profile) {
    return 'Untrusted hook workspace';
  }
  const { sandbox, root, env } = profile;
  for (const hook of spec.prePush) {
    const [command, ...args] = hook.command;
    const label = JSON.stringify(hook.command);
    await log.write(`[pre-push] ${label}\n`);
    const cwd = await realpath(join(spec.cwd, hook.cwd)).catch(() => null);
    /** @type {string|null} */
    let problem = 'its folder is not in the worktree';
    if (cwd && !relative(root, cwd).split('/').includes('..')) {
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        supervisor.kill();
      }, hook.timeoutSeconds * 1000);
      try {
        const result = await supervisor.run(
          '/usr/bin/bwrap',
          [
            ...sandbox,
            ...(hook.network ? network : []),
            '--chdir',
            cwd,
            '--',
            command,
            ...args,
          ],
          {
            cwd,
            env,
            stdio: ['ignore', log.fd, log.fd],
          }
        );
        problem = expired
          ? `timed out after ${hook.timeoutSeconds} s`
          : describeEnd(result);
      } finally {
        clearTimeout(timer);
      }
    }
    if (problem) {
      const message = `pre-push failed (${hook.failure}, ${problem}): ${label}`;
      // The full command is above the output. A long one here would take the
      // place of the output in what the agent gets.
      await log.write(`[vespiary] ${message.slice(0, 200)}\n`);
      if (hook.failure === 'block' || supervisor.reason !== 'exit') {
        return message;
      }
    }
  }
  return null;
};
