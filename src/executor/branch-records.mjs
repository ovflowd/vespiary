import { getRemoteQueue } from '#cluster/queue.mjs';
import { jobBranchOwner, watchPush } from '#git/branches/ownership.mjs';
import { watchLandings } from '#git/queue/publications.mjs';

/** @import { Observer } from '#git/branches/ownership.mjs' */
/** @import { GitGrant } from '#git/types.d.ts' */
/** @import { ExecutorRuntime, TrackedJob, FinalizeInput, FinalizeResult } from './types.d.ts' */

/** Capture only confirmed updates. This observer never verifies ownership.
 * @param {Pick<FinalizeResult,'replacedCommit'>} receipt - Evidence for the primary
 * @returns {Observer} Satellite observer */
function satelliteObserver(receipt) {
  return async (_branch, sha, move) => {
    if (typeof move === 'object' && sha && sha !== move.previous) {
      receipt.replacedCommit = move.previous;
    }
  };
}

/**
 * What Vespiary knows of the repository's branches. Only the primary's store
 * has it, so a satellite asks the primary for confirmed landings and goes
 * without the rest.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {GitGrant} grant - Its grant
 * @param {Pick<FinalizeResult,'replacedCommit'>} receipt - Evidence for the primary
 * @returns {Pick<FinalizeInput,'owner'|'names'|'landings'|'observe'>} The records
 */
export const branchRecords = (runtime, item, grant, receipt) => {
  const { services, config, clock } = runtime.ctx;
  const { job } = item.state;
  const satellite = config.cluster.mode === 'satellite';
  const remote = getRemoteQueue(runtime.ctx);
  return {
    owner: jobBranchOwner(services.kv, job.projectId, item.id),
    names: satellite ? undefined : { services, job, identity: grant.identity },
    landings: watchLandings(
      services.kv,
      job.projectId,
      grant.pushProject,
      remote ? () => remote.gitPublications(item.id, item.token) : undefined
    ),
    observe: satellite
      ? satelliteObserver(receipt)
      : watchPush(
          services,
          {
            projectId: job.projectId,
            jobId: item.id,
            now: clock.now.bind(clock),
          },
          grant
        ),
  };
};
