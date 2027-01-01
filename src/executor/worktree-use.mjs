/**
 * Who has a job's worktree in hand. A launch must not read a worktree while the
 * janitor deletes folders in it, and the janitor must not touch one that an
 * executor of this process holds: on a satellite the store does not know its
 * jobs, and the state file is written only after the worktree is in use.
 */

/** @type {Map<string, (jobId: string) => boolean>} */
const holders = new Map();

/** @type {Map<string, Promise<void>>} */
const busy = new Map();

/**
 * @param {string} home - The daemon's home
 * @param {(jobId: string) => boolean} holds - Whether its executor has the job
 */
export const registerWorktreeUser = (home, holds) => {
  holders.set(home, holds);
};

/**
 * @param {string} jobId - A job about to use its worktree
 * @returns {Promise<void> | undefined} The work to wait for, if the janitor is
 * at it
 */
export const reclaiming = jobId => busy.get(jobId);

/**
 * Runs the janitor's work on a job's worktree unless an executor has the job.
 * A launch that starts meanwhile waits for it.
 *
 * @template T
 * @param {{ home: string, jobId: string }} job - Whose worktree
 * @param {() => Promise<T>} run - The work
 * @returns {Promise<T | undefined>} Its result, or nothing when the job is held
 */
export const unlessInUse = async ({ home, jobId }, run) => {
  if (busy.has(jobId) || holders.get(home)?.(jobId)) {
    return undefined;
  }
  // No await up to here: a launch cannot slip in between.
  const gate = Promise.withResolvers();
  busy.set(jobId, gate.promise);
  try {
    return await run();
  } finally {
    busy.delete(jobId);
    gate.resolve(undefined);
  }
};
