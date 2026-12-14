import { hasErrorCode } from '#core/errors.mjs';
import { pathExists } from '#core/fs.mjs';
import { stateFile } from '#executor/state.mjs';

import { ACTIVE_JOB_STATES } from './constants.mjs';

/** @import { JanitorAction, JanitorPass } from './types.d.ts' */

/**
 * Picks a level's entry of a per-level table; a table shorter than the levels
 * repeats its last entry.
 *
 * @template T
 * @param {T[]} values - One entry per level
 * @param {number} level - The level's index
 * @returns {T} The level's entry
 */
export const byLevel = (values, level) =>
  /** @type {T} */ (values[Math.min(level, values.length - 1)]);

/**
 * Whether a job may still use its directories: the executor on this node tracks
 * it (its state file exists; on a satellite that is the only local trace of a
 * job), or the store says it is not finished. A store error aborts the pass
 * rather than counting as finished.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} id - The job's id
 * @returns {Promise<boolean>} True while the job may use them
 */
export const jobActive = async ({ services, paths }, id) => {
  const tracked = await pathExists(stateFile(paths, id));
  if (tracked) {
    return true;
  }

  try {
    const job = await services.jobs.get(id);

    return ACTIVE_JOB_STATES.has(job.state);
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return false;
    }

    throw error;
  }
};

/**
 * Runs a cleaning action when the pass applies and records the outcome: done
 * when it ran or would run, kept with the error when it failed.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {Omit<JanitorAction, 'done'> & { keptBytes?: number }} action - What
 * the action is, and the bytes reported if it fails
 * @param {() => Promise<void>} run - Performs it
 * @returns {Promise<boolean>} True unless it failed
 */
export const perform = async (pass, { keptBytes, ...action }, run) => {
  if (pass.apply) {
    try {
      await run();
    } catch (error) {
      pass.record({
        ...action,
        bytes: keptBytes ?? action.bytes,
        done: false,
        note: `kept: ${/** @type {Error} */ (error).message}`,
      });

      return false;
    }
  }

  pass.record({ ...action, done: true });

  return true;
};

/**
 * Records an item the pass leaves alone, and why.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {Omit<JanitorAction, 'done'>} action - What was kept, and why
 * @returns {void}
 */
export const keep = (pass, action) => {
  pass.record({ ...action, done: false });
};
