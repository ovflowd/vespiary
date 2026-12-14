import { join } from "node:path";

import { readJson } from "../core/fs.js";

/** @import { Paths } from '../core/paths.js' */

/**
 * The executor's per-job state (it holds the lease token) lives in the daemon's own directory, not the job directory:
 * an agent that runs as another user writes there.
 * @param {Paths} paths
 */
export const stateDir = (paths) => join(paths.home, "executor");

/**
 * @param {Paths} paths
 * @param {string} jobId
 */
export const stateFile = (paths, jobId) => join(stateDir(paths), `${jobId}.json`);

/**
 * @typedef {object} JobSummary
 * @property {'preparing' | 'launched'} phase
 * @property {'systemd' | 'detached' | 'isolated' | null} launcher
 * @property {string | null} worktree
 */

/**
 * The part of a job's executor state other modules may read (metrics): never the lease token or credentials.
 * @param {Paths} paths
 * @param {string} jobId
 * @returns {Promise<JobSummary | null>}
 */
export async function readJobSummary(paths, jobId) {
  /** @type {any} */
  const state = await readJson(stateFile(paths, jobId), null);
  if (!state) return null;
  return { phase: state.phase, launcher: state.launcher ?? null, worktree: state.workspace?.cwd ?? null };
}
