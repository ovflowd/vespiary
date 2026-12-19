import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { adminEndpoint } from './windows-pipe.mjs';

/** @import { JobPaths, Paths } from './types.d.ts' */

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * VESPIARY_HOME overrides the per-user Application Support, LocalAppData
 * or XDG data directory.
 *
 * @param {NodeJS.ProcessEnv} [env] - The environment to read
 * @returns {string} The absolute home path
 */
export const resolveHome = (env = process.env) => {
  if (env.VESPIARY_HOME) {
    return resolve(env.VESPIARY_HOME);
  }

  if (process.platform === 'darwin') {
    return resolve(
      env.HOME || homedir(),
      'Library',
      'Application Support',
      'Vespiary'
    );
  }
  if (process.platform === 'win32') {
    return resolve(
      env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
      'Vespiary'
    );
  }
  const dataHome =
    env.XDG_DATA_HOME || join(env.HOME || homedir(), '.local', 'share');

  return resolve(dataHome, 'vespiary');
};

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
