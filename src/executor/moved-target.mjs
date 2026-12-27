import { scrubError } from '#core/scrub.mjs';
import { needsCredential } from '#git/credential-wait.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { MAX_BASE_REQUEUES } from '#services/constants.mjs';

import { resumeArgs } from './completion-gate.mjs';
import { STALE_BASE } from './constants.mjs';
import { isIntegration } from './integration-job.mjs';
import { jailBroke, JailDown } from './jail-health.mjs';
import { waitForEnd } from './job-end.mjs';
import { named } from './landing-rule.mjs';
import { resumeWork } from './launch.mjs';
import { UnresolvedMerge } from './merge-work.mjs';
import { saveState } from './state.mjs';

/** @import {Failure, ExecutorRuntime, JobStatus, TrackedJob, Workspace } from './types.d.ts' */
/** @import {Offline} from './save-branch.mjs' */
/** @typedef {{targetCommit:string,targetConflicts?:string[]}} Moved */

/** Finished work goes back to its agent only for something the agent can do.
 * When a review or the merge queue follows, that is a conflict. Otherwise
 * nothing checks the work together with the newer target but the agent.
 * @param {ExecutorRuntime} runtime - Executor
 * @param {TrackedJob} item - Finished job
 * @param {string} target - Newest target commit, which the work lacks
 * @param {boolean|undefined} checkedLater - Whether another check follows
 * @returns {Promise<{failure?:Failure,moved?:Moved,update?:boolean}>} Why it goes back, or
 * how it relates to the target */
const movedTarget = async (runtime, item, target, checkedLater) => {
  const { job } = item.state;
  const workspace = /** @type {Workspace} */ (item.state.workspace);
  if (!checkedLater) {
    return sentBack(target, 'Recheck work on the updated base.');
  }
  const { tested, conflicts, kept } = await runtime.workspaces.compareTarget(
    workspace,
    job,
    target
  );
  if (
    !(kept && job.rebaseQueue) &&
    conflicts.length &&
    (job.metadata.baseRequeues ?? 0) < MAX_BASE_REQUEUES
  ) {
    return sentBack(
      target,
      `Resolve the conflicts with the target in ${named(conflicts)}.`
    );
  }
  if (
    !kept &&
    !conflicts.length &&
    item.continuation &&
    (job.metadata.baseRequeues ?? 0) < MAX_BASE_REQUEUES
  ) {
    return { update: true };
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

/** @typedef {{failure?:Failure,unasked?:Offline,moved?:Moved,resume?:string[],checksFirst?:boolean}} TargetResult */
/** Install a merge only after the comparison and before another wrapper starts.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Successful job
 * @param {string} target - Fetched commit
 * @param {{auth:Record<string,string>,checkedLater?:boolean,session?:string|null}} options - Grant and session
 * @returns {Promise<TargetResult>} Next action
 */
const updateWork = async (
  runtime,
  item,
  target,
  { auth, checkedLater, session }
) => {
  const result = await movedTarget(runtime, item, target, checkedLater);
  if (result.moved) {
    return result;
  }
  const fallback = result.failure
    ? result
    : sentBack(target, 'Recheck work on the updated base.');
  const { continuation } = item;
  if (
    !continuation ||
    item.stopping ||
    item.signalled ||
    !runtime.flags.running
  ) {
    return fallback;
  }
  const args = resumeArgs(continuation.args, session ?? null);
  const check = Boolean(
    !result.update || continuation.spec.gate || continuation.spec.prePush
  );
  if (check && !args) {
    return fallback;
  }
  const checksFirst = Boolean(result.update && continuation.spec.gate);
  return installTarget(
    runtime,
    item,
    { target, auth, check, args, checksFirst },
    fallback
  );
};

/** Save the obligation to recheck before touching the checkout. A restart
 * can then never use the previous wrapper's checks for a different tree.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Finished job
 * @param {{target:string,auth:Record<string,string>,check:boolean,args:string[]|null,checksFirst:boolean}} plan - Next turn
 * @param {TargetResult} fallback - Free retry if installation fails
 * @returns {Promise<TargetResult>} Next action
 */
const installTarget = async (
  runtime,
  item,
  { target, auth, check, args, checksFirst },
  fallback
) => {
  const { workspace, job } = item.state;
  const count = job.metadata.baseRequeues ?? 0;
  if (
    !workspace ||
    !job.project ||
    !runtime.workspaces.integrateTarget ||
    count >= MAX_BASE_REQUEUES
  ) {
    return fallback;
  }
  try {
    item.state.refreshing = target;
    await saveState(runtime.paths, item);
    const updated = await runtime.workspaces.integrateTarget(
      workspace,
      {
        ...job,
        metadata: { ...job.metadata, baseRequeues: count + 1 },
      },
      job.project,
      { target, auth }
    );
    item.state.workspace = updated;
    if (!check && !updated.pendingMerge) {
      delete item.state.refreshing;
      await saveState(runtime.paths, item);
      return {};
    }
    if (!args) {
      return fallback;
    }
    job.metadata.baseRequeues = count + 1;
    return { resume: args, checksFirst: checksFirst && !updated.pendingMerge };
  } catch (error) {
    // A partially installed merge must never be published as checked work.
    runtime.log.warn(
      { jobId: item.id, reason: scrubError(error) },
      'could not integrate the moved target'
    );
    return fallback;
  }
};

/** Recheck the target after the agent and its checks have stopped.
 * @param {ExecutorRuntime} runtime - Executor
 * @param {TrackedJob} item - Job holding the worktree
 * @param {string|null} [session] - Session reported by the successful wrapper
 * @returns {Promise<TargetResult>} Why the
 * agent has to run again, why nobody could say, or where the target is now */
export async function checkTarget(runtime, item, session) {
  if (item.state.refreshing) {
    return sentBack(item.state.refreshing, 'Recheck work on the updated base.');
  }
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
    try {
      const target = await runtime.workspaces.refreshBase(
        workspace,
        job,
        job.project,
        transport.env
      );
      if (!target) {
        return {};
      }
      job.rebaseQueue = grant.rebaseQueue;
      return await updateWork(runtime, item, target, {
        auth: transport.env,
        checkedLater: grant.checkedLater,
        session,
      });
    } finally {
      await transport.dispose();
    }
  } catch (error) {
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
    return { unasked: { reason, credential: needsCredential(error) } };
  }
}

/** Resume the wrapper when the updated work needs another turn.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Finished job
 * @param {JobStatus} status - Provider result
 * @returns {Promise<TargetResult | 'resumed' | false>} Publication decision
 */
export const refreshTarget = async (runtime, item, status) => {
  if (
    status.rechecked &&
    status.gatePassed &&
    item.state.previousReport !== undefined
  ) {
    status.resultText = item.state.previousReport;
  }
  const target = await checkTarget(runtime, item, status.sessionId);
  if (target.resume) {
    try {
      await resumeWork(
        runtime,
        item,
        target.resume,
        target.checksFirst ? status : undefined
      );
      return 'resumed';
    } catch (error) {
      const ended = await waitForEnd(runtime, item);
      if (!ended) {
        return false;
      }
      target.failure = {
        baseMoved: true,
        retryable: true,
        error: scrubError(error),
      };
    }
  }
  return target;
};
