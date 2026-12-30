import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { readJson } from '#core/fs.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { ExecJob, JobState, JobSummary, TrackedJob } from './types.d.ts' */

/**
 * The executor's per-job state (it holds the lease token) lives in the daemon's
 * own directory, not the job directory: an agent that runs as another user
 * writes there.
 *
 * @param {Paths} paths - The daemon's paths
 * @returns {string} The directory holding every job's state
 */
export const stateDir = paths => join(paths.home, 'executor');

/**
 * Where one job's executor state is kept.
 *
 * @param {Paths} paths - The daemon's paths
 * @param {string} jobId - The job
 * @returns {string} Its state file
 */
export const stateFile = (paths, jobId) =>
  join(stateDir(paths), `${jobId}.json`);

/**
 * A job's saved executor state.
 *
 * @param {Paths} paths - The daemon's paths
 * @param {string} jobId - The job
 * @returns {Promise<JobState | null>} Its state, or null when none was saved
 */
export const loadState = async (paths, jobId) => {
  /** @type {JobState | null} */
  const state = await readJson(stateFile(paths, jobId), null);

  return state;
};

/**
 * Persists a tracked job's state.
 *
 * @param {Paths} paths - The daemon's paths
 * @param {TrackedJob} item - The job
 * @returns {Promise<void>}
 */
export const saveState = (paths, item) =>
  writeJsonAtomic(stateFile(paths, item.id), item.state);

/**
 * The state of a new attempt at a job, before anything is prepared.
 *
 * @param {ExecJob} job - The leased job
 * @returns {JobState} Its state, with a fresh attempt id
 */
export const freshState = job => ({
  job,
  attempt: randomUUID(),
  phase: 'preparing',
  accountId: null,
  model: job.model ?? null,
  effort: job.effort,
  workspace: null,
  guard: null,
  push: false,
  tokenId: null,
  secretFiles: [],
  lentLogin: null,
  timeoutAt: null,
  timeoutMin: 0,
  launchedAt: null,
  launcher: null,
  usageRecorded: false,
});

/**
 * The part of a job's executor state other modules may read (metrics): never
 * the lease token or credentials.
 *
 * @param {Paths} paths - The daemon's paths
 * @param {string} jobId - The job
 * @returns {Promise<JobSummary | null>} Its phase, launcher, wrapper and
 * worktree, or null when it has no state
 */
export const readJobSummary = async (paths, jobId) => {
  const state = await loadState(paths, jobId);
  if (!state) {
    return null;
  }

  return {
    phase: state.phase,
    launcher: state.launcher ?? null,
    wrapper: state.wrapper ?? null,
    worktree: state.workspace?.cwd ?? null,
  };
};

/**
 * Whether a job on this node may still use an account's login. Read from the
 * saved states, which a restarted daemon has before it found its jobs again,
 * and which go only once a job is over. A job being prepared may have picked
 * the account without a word of it in its state yet.
 *
 * @param {Paths} paths - The daemon's paths
 * @param {{ id: string, provider?: string }} account - The account, and its
 * provider if that is still known
 * @returns {Promise<boolean>} True while one may use it
 */
export const usesAccount = async (paths, { id, provider }) => {
  /** @type {string[]} */
  let names = [];
  try {
    names = await readdir(stateDir(paths));
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }

  for (const name of names.filter(file => file.endsWith('.json'))) {
    const state = await loadState(paths, name.slice(0, -'.json'.length));
    if (!state) {
      continue;
    }

    const { job, phase, accountId, fixAccountId } = state;
    const picking =
      phase !== 'launched' &&
      (provider === undefined ||
        job.provider === provider ||
        job.firstFixModel?.startsWith(`${provider}:`));
    if (picking || accountId === id || fixAccountId === id) {
      return true;
    }
  }

  return false;
};
