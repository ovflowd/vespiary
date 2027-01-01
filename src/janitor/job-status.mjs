import { hasErrorCode } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { stateFile } from '#executor/state.mjs';

import { ACTIVE_JOB_STATES } from './constants.mjs';

/** @import { JanitorPass } from './types.d.ts' */

/**
 * Where a job stands for its directories: `active` while the executor on this
 * node tracks it (its state file exists; on a satellite that is the only
 * local trace of a job) or the store says it is not finished, `gone` once the
 * store recorded that it was deleted from the history, else `finished`. A job
 * the store does not know was not deleted: a satellite's store knows none of
 * its jobs, and a new or restored database does not know them all. A store
 * error aborts the pass rather than counting as finished.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} id - The job's id
 * @returns {Promise<'active' | 'finished' | 'gone'>} The job's status
 */
export const jobStatus = async ({ services, paths }, id) => {
  const tracked = await pathExists(stateFile(paths, id));
  if (tracked) {
    return 'active';
  }

  try {
    const job = await services.jobs.get(id);

    return ACTIVE_JOB_STATES.has(job.state) ? 'active' : 'finished';
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      const deleted = await services.jobs.wasDeleted(id);

      return deleted ? 'gone' : 'finished';
    }

    throw error;
  }
};

/**
 * Whether a job may still use its directories (see `jobStatus`).
 *
 * @param {JanitorPass} pass - The running pass
 * @param {string} id - The job's id
 * @returns {Promise<boolean>} True while the job may use them
 */
export const jobActive = async (pass, id) => {
  const status = await jobStatus(pass, id);

  return status === 'active';
};
