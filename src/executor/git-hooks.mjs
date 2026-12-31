import { realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { REAL_COMMITS_ENV } from '#core/constants.mjs';

import { REAL_OBJECTS } from './constants.mjs';
import { gitConfigEnv } from './git.mjs';
import { detectProcMode, hookProcArgs } from './sandbox-probe.mjs';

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

/** Mount only the toolchain, worktree and read-only Git data.
 * @param {LaunchSpec} spec - Daemon-selected paths
 * @param {string|undefined} path - Executable search path for the hook
 * @returns {Promise<{ sandbox: string[]; root: string; env: { GIT_NO_REPLACE_OBJECTS: '1'; GIT_GRAFT_FILE: '/dev/null/none'; PATH: string; HOME: string; TMPDIR: string; CI: string; GIT_CONFIG_NOSYSTEM: string; GIT_TERMINAL_PROMPT: string; }; } | null>}
 * Null when the hook context cannot be sandboxed.
 */
const hookSandbox = async (spec, path) => {
  const { root, commonDir } = spec.hookWorkspace ?? {
    root: spec.cwd,
    commonDir: null,
  };
  const actualRoot = await realpath(root).catch(() => null);
  let actualCommon = null;
  if (commonDir) {
    actualCommon = await realpath(commonDir).catch(() => null);
  }
  if (actualRoot !== root || actualCommon !== commonDir) {
    return null;
  }
  const sandbox = [...baseSandbox, '--bind', root, root];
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
      ...REAL_OBJECTS,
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
  /** @type {Map<boolean, string[]>} */
  const layouts = new Map();
  for (const hook of spec.prePush) {
    const [command, ...args] = hook.command;
    const label = JSON.stringify(hook.command);
    await log.write(`[pre-push] ${label}\n`);
    const cwd = await realpath(join(spec.cwd, hook.cwd)).catch(() => null);
    /** @type {string|null} */
    let problem = 'its folder is not in the worktree';
    if (cwd && !relative(root, cwd).split('/').includes('..')) {
      const shareNet = hook.network === true;
      let layout = layouts.get(shareNet);
      if (!layout) {
        layout = [...sandbox, ...(shareNet ? network : [])];
        // The hook filesystem has no host /proc mount to cover.
        const proc = await detectProcMode({ PATH: '/usr/bin:/bin' }, layout);
        layout.push(...hookProcArgs(proc));
        layouts.set(shareNet, layout);
      }
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        supervisor.kill();
      }, hook.timeoutSeconds * 1000);
      try {
        const result = await supervisor.run(
          '/usr/bin/bwrap',
          [...layout, '--chdir', cwd, '--', command, ...args],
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
