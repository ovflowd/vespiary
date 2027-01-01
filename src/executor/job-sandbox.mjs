/**
 * The executor's own bubblewrap around a job that writes, for a CLI whose
 * sandbox cannot be built on a node with an agent user (`Invocation.confined`).
 */
import { lstat, open, realpath } from 'node:fs/promises';
import { delimiter, dirname, join, relative, sep } from 'node:path';

import { rebuiltHome } from './review-folders.mjs';
import {
  detectProcMode,
  restrictWrites,
  sandboxedCommand,
} from './sandbox-probe.mjs';

/** @import { LaunchSpec, Workspace, WrapperRun } from './types.d.ts' */

/** Codex keeps these read-only below a folder it may write. */
const PROTECTED = ['.git', '.codex', '.agents'];

/** The signer's socket, which the agent of a job that writes may use. */
const SIGNER_DIR = '/run/vespiary-signer';

/**
 * @param {{ confined?: boolean }} invocation - The provider's invocation
 * @param {Workspace} workspace - The job's workspace
 * @returns {LaunchSpec['confine']} What the wrapper needs to build the sandbox,
 * or null for an invocation that brings its own
 */
export const confinement = ({ confined }, { root, commonDir, gitDir }) =>
  confined ? { root, commonDir, gitDir } : null;

/**
 * @param {string} path - An absolute path
 * @param {string} folder - An absolute folder
 * @returns {boolean} Whether the path lies in the folder
 */
const isBelow = (path, folder) => path.startsWith(folder + sep);

/**
 * @param {string} flag - Bubblewrap's mount option
 * @param {string[]} paths - What to mount at the same place
 * @returns {string[]} The arguments
 */
const binds = (flag, paths) => paths.flatMap(path => [flag, path, path]);

/**
 * A link would be followed to wherever it leads.
 *
 * @param {string[]} folders - Writable folders
 * @returns {Promise<string[]>} What stays read-only in them
 */
const protectedPaths = async folders => {
  const paths = folders.flatMap(folder =>
    PROTECTED.map(name => join(folder, name))
  );
  const found = await Promise.all(
    paths.map(async path => {
      const info = await lstat(path).catch(() => null);

      return info && !info.isSymbolicLink() ? path : null;
    })
  );

  return found.filter(path => path !== null);
};

/**
 * Programs installed in Vespiary's home, which is built again without them.
 *
 * @param {string} home - Vespiary's home
 * @param {string} path - The job's PATH
 * @returns {string[]} The folders of PATH in the home, but none that holds jobs'
 * work
 */
const homePrograms = (home, path) => {
  const closed = ['jobs', 'worktrees', 'repos'].map(name => join(home, name));

  return path
    .split(delimiter)
    .map(dir => join(dir))
    .filter(
      dir =>
        isBelow(dir, home) &&
        !closed.some(folder => dir === folder || isBelow(dir, folder))
    );
};

/**
 * Sockets the job needs that lie in a folder the sandbox hides, such as that of
 * a rootless Docker for a job with a GPU.
 *
 * @param {Record<string, string>} env - The job's environment
 * @param {string[]} hidden - Folders that look empty inside
 * @returns {string[]} The sockets to put back
 */
const neededSockets = ({ DOCKER_HOST: docker = '' }, hidden) => {
  const socket = docker.startsWith('unix://') ? docker.slice(7) : '';

  return hidden.some(dir => isBelow(socket, dir)) ? [socket] : [];
};

/**
 * Bubblewrap 0.11 follows a committed link and mounts its target writable.
 *
 * @param {string} root - The worktree
 * @param {string} cwd - The project's folder in it
 * @returns {Promise<void>}
 * @throws {Error} When a link leads elsewhere
 */
export const assertNoLink = async (root, cwd) => {
  const realRoot = await realpath(root);
  const realCwd = await realpath(cwd);
  if (realCwd !== join(realRoot, relative(root, cwd))) {
    throw new Error(`Cannot confine a job whose folder is a link: ${cwd}`);
  }
};

/**
 * Vespiary's home holds only what this job needs: its own folder, read-only but
 * for its scratch, account home and report, its own worktree and the clone that
 * belongs to. Other jobs' folders, worktrees and logins are not there. The rest
 * of the host is read-only, except /tmp, which systemd makes private to the job.
 * The network is the host's.
 *
 * @param {WrapperRun} run - A launch with `spec.confine`
 * @param {{ command: string, args: string[] }} invocation - The program and its
 * arguments
 * @returns {Promise<{ command: string, args: string[] }>} What to run
 * @throws {Error} When the job is not in a job folder: it never runs unconfined
 */
const confinedCommand = async (run, { command, args }) => {
  const { spec, files, env, mode } = run;
  const { root, commonDir } =
    /** @type {NonNullable<LaunchSpec['confine']>} */ (spec.confine);
  const home = dirname(dirname(files.dir));
  // A program below a parent the agent user may only pass through is put back.
  const rebuilt = rebuiltHome(files.scratch, [
    command,
    ...(env.PATH ?? '').split(delimiter),
  ]);
  const [, top] = rebuilt;
  if (!top) {
    throw new Error(`Cannot confine a job outside a job folder: ${files.dir}`);
  }

  await assertNoLink(root, spec.cwd);

  const reports = spec.args.includes(files.result) ? [files.result] : [];
  for (const report of reports) {
    const file = await open(report, 'a', mode);
    await file.close();
  }
  const others = [join(home, 'worktrees'), join(home, 'repos')];
  const clone =
    commonDir && isBelow(commonDir, join(home, 'repos'))
      ? [dirname(commonDir)]
      : [];
  const writable = [
    spec.cwd,
    files.scratch,
    ...(commonDir ? [commonDir] : []),
    ...reports,
  ];
  const readOnly = await protectedPaths([...new Set([root, spec.cwd])]);
  const hidden = (run.hidden ?? []).filter(dir => dir !== SIGNER_DIR);

  const mounts = [
    ...binds('--bind', ['/tmp']),
    ...rebuilt,
    ...binds('--ro-bind-try', homePrograms(home, env.PATH ?? '')),
    ...hidden.flatMap(dir => ['--tmpfs', dir]),
    ...others.flatMap(dir => ['--tmpfs', dir]),
    ...binds('--ro-bind', [...clone, ...(root === spec.cwd ? [] : [root])]),
    ...binds('--bind', writable),
    ...binds('--bind-try', env.CODEX_HOME ? [env.CODEX_HOME] : []),
    // The registrations of all worktrees, this job's included: nothing commits.
    ...binds('--ro-bind-try', commonDir ? [join(commonDir, 'worktrees')] : []),
    ...binds('--ro-bind', readOnly),
    ...binds('--ro-bind-try', neededSockets(env, hidden)),
    ...[top, ...others].flatMap(dir => ['--remount-ro', dir]),
  ];

  const procMode = await detectProcMode(env);
  const boxed = restrictWrites([], [command, ...args], procMode);
  boxed.splice(boxed.indexOf('--'), 0, ...mounts);

  return { command: 'bwrap', args: boxed };
};

/**
 * A job's agent in the sandbox its launch asks for: a confined one that writes,
 * a review that may write only its scratch, or none of the executor's.
 *
 * @param {WrapperRun} run - The launch
 * @param {{ command: string, args: string[] }} invocation - The program and its
 * arguments
 * @returns {Promise<{ command: string, args: string[] }>} What to run
 */
export const jobCommand = (run, invocation) =>
  run.spec.confine
    ? confinedCommand(run, invocation)
    : sandboxedCommand([run.files.scratch], invocation, run.env, {
        enabled: Boolean(run.spec.review),
        hidden: run.hidden,
        readOnly: [
          join(run.files.scratch, 'index'),
          join(run.files.scratch, 'export', '.git'),
        ],
      });
