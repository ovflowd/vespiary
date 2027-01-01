import { realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { REAL_COMMITS_ENV } from '#core/constants.mjs';

import { REAL_OBJECTS } from './constants.mjs';
import { gitConfigEnv } from './git.mjs';
import { startEgress } from './hook-egress.mjs';
import { detectProcMode } from './sandbox-probe.mjs';

/** @import {FileHandle} from 'node:fs/promises' */
/** @import {ChildExit, LaunchSpec, Supervisor} from './types.d.ts' */

/** The public certificates, where the common systems keep them. */
const certificates = [
  '/etc/ssl/certs',
  '/etc/ca-certificates',
  '/etc/pki/tls/certs',
  '/etc/pki/ca-trust',
].flatMap(dir => ['--ro-bind-try', dir, dir]);

const network = [
  '--share-net',
  '--ro-bind-try',
  '/etc/resolv.conf',
  '/etc/resolv.conf',
  ...certificates,
];

const RELAY = fileURLToPath(new URL('hook-relay.mjs', import.meta.url));
const INSIDE = { relay: '/run/relay.mjs', socket: '/run/egress.sock' };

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
  const procMode = await detectProcMode({ PATH: '/usr/bin:/bin' });
  // Hooks expose only their own processes. If a fresh procfs is unavailable,
  // leave /proc empty inside the sandbox.
  const proc = procMode === 'mount' ? ['--proc', '/proc'] : ['--dir', '/proc'];
  const sandbox = [...baseSandbox, ...proc, '--bind', root, root];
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

/** A sandbox without a network, whose one way out is the proxy.
 * @param {string} socket - The socket of the proxy
 * @param {string[]} command - The command and its arguments
 * @returns {{ options: string[], argv: string[] }} What Bubblewrap gets more,
 * and what it runs
 */
const listed = (socket, command) => ({
  options: [
    ...certificates,
    '--ro-bind',
    process.execPath,
    process.execPath,
    '--ro-bind',
    RELAY,
    INSIDE.relay,
    '--ro-bind',
    socket,
    INSIDE.socket,
  ],
  argv: [process.execPath, INSIDE.relay, INSIDE.socket, ...command],
});

/**
 * @param {NonNullable<LaunchSpec['prePush']>[number]} hook - One push command
 * @param {{ cwd: string, sandbox: string[], env: NodeJS.ProcessEnv }} profile
 * - Its folder, checked, and the sandbox of the job
 * @param {Pick<Supervisor,'run'|'kill'>} supervisor - Job process group
 * @param {FileHandle} log - Job stderr
 * @returns {Promise<string|null>} What went wrong, if anything
 */
const runHook = async (hook, { cwd, sandbox, env }, supervisor, log) => {
  let egress;
  let reach = { options: hook.network ? network : [], argv: hook.command };
  if (hook.hosts) {
    try {
      egress = await startEgress(hook.hosts, host => {
        const line = `[vespiary] hook network: ${host} is not a listed host\n`;
        log.write(line).catch(() => {});
      });
    } catch (error) {
      const { message } = /** @type {Error} */ (error);
      return `no proxy for the listed hosts, so it did not run: ${message}`;
    }
    reach = listed(egress.socket, hook.command);
  }
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    supervisor.kill();
  }, hook.timeoutSeconds * 1000);
  try {
    const result = await supervisor.run(
      '/usr/bin/bwrap',
      [...sandbox, ...reach.options, '--chdir', cwd, '--', ...reach.argv],
      { cwd, env, stdio: ['ignore', log.fd, log.fd] }
    );
    return expired
      ? `timed out after ${hook.timeoutSeconds} s`
      : describeEnd(result);
  } finally {
    clearTimeout(timer);
    await egress?.close();
  }
};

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
    const label = JSON.stringify(hook.command);
    await log.write(`[pre-push] ${label}\n`);
    const cwd = await realpath(join(spec.cwd, hook.cwd)).catch(() => null);
    /** @type {string|null} */
    let problem = 'its folder is not in the worktree';
    if (cwd && !relative(root, cwd).split('/').includes('..')) {
      problem = await runHook(hook, { cwd, sandbox, env }, supervisor, log);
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
