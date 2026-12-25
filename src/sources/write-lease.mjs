import { every } from '#core/schedule.mjs';

import { WRITE_LEASE_MS, WRITE_LEASE_PREFIX } from './constants.mjs';

/** @import { SourcesDeps } from './types.d.ts' */

/**
 * Runs `task` while this node holds the store lease on a project's writes,
 * renewed as long as it runs, so two nodes of a cluster never apply writes
 * of one project side by side. Without the lease nothing runs: another node
 * is writing, and a later sweep tries again. A lease lost while the task
 * runs aborts the signal it is given, so it stops before writing.
 *
 * @template T
 * @param {SourcesDeps} deps - The services, logger and node id
 * @param {string} projectId - The project
 * @param {(signal: AbortSignal) => Promise<T>} task - The work
 * @returns {Promise<T | null>} What `task` returns, or null without the
 * lease
 */
export const withWriteLease = async (deps, projectId, task) => {
  const { leases } = deps.services;
  const name = `${WRITE_LEASE_PREFIX}${projectId}`;
  const taken = await leases.acquire(name, deps.nodeId, WRITE_LEASE_MS);

  if (!taken.acquired || !taken.lease) {
    return null;
  }

  const { epoch } = taken.lease;
  const lost = new AbortController();
  const renewal = every(
    WRITE_LEASE_MS / 3,
    async () => {
      const held = await leases.renew(name, deps.nodeId, epoch, WRITE_LEASE_MS);

      if (!held) {
        deps.log.warn({ projectId }, 'the lease on a source write was lost');
        lost.abort(
          new Error(
            "this node lost the lease on the project's writes before writing"
          )
        );
      }
    },
    error =>
      deps.log.warn(
        { err: error, projectId },
        'renewing the lease on a source write failed'
      )
  );

  try {
    return await task(lost.signal);
  } finally {
    clearInterval(renewal);

    try {
      await leases.release(name, deps.nodeId, epoch);
    } catch (error) {
      // It runs out on its own; the write's outcome is what matters here.
      deps.log.warn(
        { err: error, projectId },
        'releasing the lease on a source write failed'
      );
    }
  }
};
