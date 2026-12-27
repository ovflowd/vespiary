import { scrubError } from '#core/scrub.mjs';
import { needsCredential } from '#git/credential-wait.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { MAX_BASE_REQUEUES } from '#services/constants.mjs';

import { STALE_BASE } from './constants.mjs';
import { isIntegration } from './integration-job.mjs';
import { jailBroke, JailDown } from './jail-health.mjs';
import { named } from './landing-rule.mjs';
import { UnresolvedMerge } from './merge-work.mjs';

/** @import {Failure, ExecutorRuntime, TrackedJob, Workspace } from './types.d.ts' */
/** @typedef {{targetCommit:string,targetConflicts?:string[]}} Moved */

/** Finished work goes back to its agent only for something the agent can do.
 * When a review or the merge queue follows, that is a conflict. Otherwise
 * nothing checks the work together with the newer target but the agent.
 * @param {ExecutorRuntime} runtime - Executor
 * @param {TrackedJob} item - Finished job
 * @param {string} target - Newest target commit, which the work lacks
 * @param {boolean|undefined} checkedLater - Whether another check follows
 * @returns {Promise<{failure?:Failure,moved?:Moved}>} Why it goes back, or
 * how it relates to the target */
const movedTarget = async (runtime, item, target, checkedLater) => {
  const { job } = item.state;
  const workspace = /** @type {Workspace} */ (item.state.workspace);
  if (!checkedLater) {
    return sentBack(target, 'Recheck work on the updated base.');
  }
  const { tested, conflicts } = await runtime.workspaces.compareTarget(
    workspace,
    job,
    target
  );
  if (
    conflicts.length &&
    (job.metadata.baseRequeues ?? 0) < MAX_BASE_REQUEUES
  ) {
    return sentBack(
      target,
      `Resolve the conflicts with the target in ${named(conflicts)}.`
    );
  }
  workspace.baseCommit = tested;
  return {
    moved: {
      targetCommit: target,
      targetConflicts: conflicts.length ? conflicts : undefined,
    },
  };
};

/** @param {string} target - Newest target commit
 * @param {string} task - What the agent has to do
 * @returns {{failure:Failure}} A retry that uses no attempt */
const sentBack = (target, task) => ({
  failure: {
    error: `${STALE_BASE} (${target}). ${task}`,
    baseMoved: true,
    retryable: true,
  },
});

/** Recheck the target after the agent and its checks have stopped.
 * @param {ExecutorRuntime} runtime - Executor
 * @param {TrackedJob} item - Job holding the worktree
 * @returns {Promise<{failure?:Failure,unasked?:string,moved?:Moved}>} Why the
 * agent has to run again, why nobody could say, or where the target is now */
export async function checkTarget(runtime, item) {
  const { workspace, job } = item.state;
  if (
    !workspace?.isGit ||
    !job.project ||
    job.mode !== 'rw' ||
    isIntegration(job) ||
    !runtime.workspaces.refreshBase ||
    !['path', 'git'].includes(job.project.sourceKind)
  ) {
    return {};
  }
  try {
    const grant = await runtime.git.grant(item, 'job');
    const transport = await prepareTransport(
      runtime.paths.home,
      grant.transport
    );
    let target;
    try {
      target = await runtime.workspaces.refreshBase(
        workspace,
        job,
        job.project,
        transport.env
      );
    } finally {
      await transport.dispose();
    }
    if (!target) {
      return {};
    }
    const result = await movedTarget(runtime, item, target, grant.checkedLater);
    return result;
  } catch (error) {
    if (item.state.push && needsCredential(error)) {
      throw error;
    }
    const waits = await jailBroke(runtime, error);
    if (waits) {
      // Decided here: who catches this does not try the jail a second time.
      throw new JailDown(/** @type {Error} */ (error).message, {
        cause: error,
      });
    }
    const reason = scrubError(error, 1000);
    if (error instanceof UnresolvedMerge) {
      return { failure: { error: reason, retryable: true } };
    }
    runtime.log.warn({ jobId: item.id, reason }, 'could not check the target');
    return { unasked: reason };
  }
}
