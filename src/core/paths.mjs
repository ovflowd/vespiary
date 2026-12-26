import { statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';

import { adminEndpoint } from './windows-pipe.mjs';

/** @import { JobPaths, Paths } from './types.d.ts' */

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Identifies an installation even if only part of init completed.
 * @param {string} file - A possible state file
 * @returns {boolean} Whether the expected state path identifies a regular file.
 */
const stateFile = file =>
  statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

/**
 * @param {NodeJS.ProcessEnv} env - CLI environment
 * @param {NodeJS.Platform} platform - Target system
 * @returns {string}
 * The home directory selected for the supplied environment and platform.
 */
const userHome = (env, platform) =>
  env.HOME || (platform === 'win32' && env.USERPROFILE) || homedir();

/**
 * Keeps pre-desktop installs in place until the user migrates them.
 * @param {NodeJS.ProcessEnv} env - CLI environment
 * @param {NodeJS.Platform} [platform] - Target system
 * @param {(file:string)=>boolean} [isFile] - State file probe
 * @returns {{ home: string; reason: string; target: string; legacy: boolean; }}
 * The chosen daemon home and the standard target available for migration.
 */
export const homeSelection = (
  env,
  platform = process.platform,
  isFile = stateFile
) => {
  const path = platform === 'win32' ? win32 : posix;
  const user = userHome(env, platform);
  const legacy = path.resolve(
    env.XDG_DATA_HOME || path.join(user, '.local', 'share'),
    'vespiary'
  );
  let target = legacy;
  if (platform === 'darwin') {
    target = path.resolve(user, 'Library', 'Application Support', 'Vespiary');
  } else if (platform === 'win32') {
    target = path.resolve(
      env.LOCALAPPDATA ||
        path.join(env.USERPROFILE || user, 'AppData', 'Local'),
      'Vespiary'
    );
  }
  if (env.VESPIARY_HOME) {
    return {
      home: path.resolve(env.VESPIARY_HOME),
      reason: 'VESPIARY_HOME',
      target,
      legacy: false,
    };
  }
  /**
   * @param {string} dir - Candidate home
   * @returns {boolean}
   * Whether the directory contains any recognized state file.
   */
  const installed = dir =>
    ['config.yaml', 'vespiary.db', 'master.key'].some(name =>
      isFile(path.join(dir, name))
    );
  if (path.relative(legacy, target) && installed(legacy)) {
    return {
      home: legacy,
      reason: 'existing legacy installation',
      target,
      legacy: true,
    };
  }
  return {
    home: target,
    reason:
      platform === 'linux' && env.XDG_DATA_HOME
        ? 'XDG_DATA_HOME'
        : 'platform default',
    target,
    legacy: false,
  };
};

/**
 * @param {NodeJS.ProcessEnv} [env] - The environment to read
 * @returns {string} The absolute home path
 */
export const resolveHome = (env = process.env) => homeSelection(env).home;

/**
 * Checks that a project or job id is safe as one path segment.
 *
 * @param {string} value - The id
 * @returns {string} The id, unchanged
 * @throws {TypeError} When the id could escape its directory
 */
const safeSegment = value => {
  if (!SAFE_SEGMENT.test(value) || value.includes('..')) {
    throw new TypeError(`unsafe path segment: ${JSON.stringify(value)}`);
  }

  return value;
};

/**
 * The job file each log kind the API serves reads: the agent's output, its
 * stderr, and the project's setup command.
 */
export const JOB_LOG_FILE = Object.freeze(
  /** @type {const} */ ({ output: 'output', log: 'stderr', setup: 'setup' })
);

/**
 * The files a job writes in its own directory.
 *
 * @param {string} dir - The job directory
 * @returns {JobPaths} The job's paths
 */
const jobPaths = dir => ({
  dir,
  prompt: join(dir, 'prompt.md'),
  output: join(dir, 'output.jsonl'),
  stderr: join(dir, 'stderr.log'),
  setup: join(dir, 'setup.log'),
  result: join(dir, 'result.md'),
  status: join(dir, 'status.json'),
  pidfile: join(dir, 'pid'),
  scratch: join(dir, 'scratch'),
});

/**
 * Every path under a Vespiary home.
 *
 * @param {string} home - The home directory
 * @returns {Paths} The paths, with helpers for per-project and per-job
 * directories
 */
export const createPaths = home => {
  const root = resolve(home);
  const run = join(root, 'run');

  return {
    home: root,
    config: join(root, 'config.yaml'),
    masterKey: join(root, 'master.key'),
    nodeId: join(root, 'node-id'),
    db: join(root, 'vespiary.db'),
    run,
    socket: adminEndpoint(join(run, 'vespiary.sock')),
    pidfile: join(run, 'vespiary.pid'),
    reposDir: join(root, 'repos'),
    worktreesDir: join(root, 'worktrees'),
    jobsDir: join(root, 'jobs'),
    files: join(root, 'files'),
    logs: join(root, 'logs'),
    orchestrator: join(root, 'orchestrator'),

    /**
     * A project's shared clone.
     *
     * @param {string} project - The project id
     * @returns {string} The repository directory
     */
    repo: project => join(root, 'repos', safeSegment(project)),

    /**
     * A project's worktrees directory, or one job's worktree in it.
     *
     * @param {string} project - The project id
     * @param {string} [jobId] - The job id
     * @returns {string} The worktree directory
     */
    worktree: (project, jobId) =>
      jobId === undefined
        ? join(root, 'worktrees', safeSegment(project))
        : join(root, 'worktrees', safeSegment(project), safeSegment(jobId)),

    /**
     * A job's directory and the files in it.
     *
     * @param {string} jobId - The job id
     * @returns {JobPaths} The job's paths
     */
    job: jobId => jobPaths(join(root, 'jobs', safeSegment(jobId))),
  };
};

/**
 * Creates every top-level directory with mode 0700.
 *
 * @param {Paths} paths - The home's paths
 * @returns {Promise<void>}
 */
export const ensureHomeDirs = async paths => {
  for (const dir of [
    paths.home,
    paths.run,
    paths.reposDir,
    paths.worktreesDir,
    paths.jobsDir,
    paths.files,
    paths.logs,
    paths.orchestrator,
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
};
