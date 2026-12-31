import { z } from 'zod';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { toJob } from '../job-model.mjs';
import { enrollReview } from '../merge-policy.mjs';
import { cancelReviews } from './cancel-reviews.mjs';
import { endedSince, pushedSince } from './late-answer.mjs';
import { policyFor } from './policy.mjs';
import {
  activeSeries,
  endedByOwner,
  freshAfterLoop,
  transition,
  withdrawOwnerRequest,
} from './state.mjs';
import { sha } from './verdict.mjs';

/** @import { Job, JobResult, QueueDeps, ServiceDeps } from '../types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { Round } from './prompts.mjs' */
/** @import { Asked } from './late-answer.mjs' */

/** Serialize all callers on the parent, including orchestrators and the daemon.
 * @param {QueueDeps} deps - Queue services
 * @param {string} self - Newly queued or reactivated job
 * @param {{kind:string,mode?:string,parentId?:string|null,metadata:Record<string,unknown>}} job - Queue data
 * @param {boolean} [managed] - The daemon attaches the review in its own transition */
export async function startReview(deps, self, job, managed = false) {
  const id = job.parentId;
  if (job.kind !== 'review' || !id) {
    return;
  }
  const head = job.metadata.reviewCommit;
  const { store } = deps;
  const parent = await store.get('SELECT review_root FROM jobs WHERE id=?', [
    id,
  ]);
  const root = await store.get(
    `SELECT * FROM jobs WHERE id=?${forUpdate(store)}`,
    [parent?.review_root ?? id]
  );
  let work = root;
  if (parent?.review_root) {
    work = await store.get(`SELECT * FROM jobs WHERE id=?${forUpdate(store)}`, [
      id,
    ]);
  }
  // An older job can start again after a newer one, even in the same millisecond.
  await store.run(
    `UPDATE jobs SET review_attempt = (
      SELECT MAX(review_attempt) + 1 FROM jobs WHERE parent_id=? AND kind='review'
    ) WHERE id=?`,
    [id, self]
  );
  const pinned = await checkReviewSlot(deps, self, root, { workId: id, head });
  if (!pinned) {
    return;
  }
  if (!managed && root && work) {
    const source = toJob(work);
    if (pinnedTo(source, job)) {
      await attachReview(deps, root, source, self);
    }
  }
}

/**
 * Refuses a second review of the same candidate and tells whether there is one to hold.
 *
 * @param {QueueDeps} deps - Queue
 * @param {string} self - Review being started
 * @param {Row|null|undefined} root - Locked work item
 * @param {{workId:string,head:unknown}} slot - Candidate
 * @returns {Promise<boolean>} Whether the slot was checked
 */
async function checkReviewSlot(deps, self, root, slot) {
  const policy = fromJson(root?.review_data, {});
  const convergence =
    policy.policy === 'converge' && activeSeries.includes(root?.review_status);
  if (!sha.safeParse(slot.head).success) {
    if (convergence) {
      throw conflict(
        'Wait for the current fix commit before requesting a review'
      );
    }
    return false;
  }
  await assertReviewSlot(deps, self, {
    ...slot,
    rootId: convergence ? root?.id : null,
    current: policy.workId,
  });
  return true;
}

/** @param {QueueDeps} deps - Queue
 * @param {string} self - Review being started
 * @param {{workId:string,rootId:string|null,head:unknown,current?:string}} slot - Locked work item */
async function assertReviewSlot(
  { store },
  self,
  { workId, rootId, head, current }
) {
  if (rootId && current !== workId) {
    throw conflict('Review the current work item head');
  }
  const active = await store.all(
    `SELECT id,metadata FROM jobs WHERE kind='review' AND (parent_id=? OR review_root=?) AND state IN ('queued','leased','running','parked')`,
    [workId, rootId]
  );
  const duplicate = active.find(
    other =>
      other.id !== self &&
      (rootId || fromJson(other.metadata, {}).reviewCommit === head)
  );
  if (duplicate) {
    throw conflict(`Review ${duplicate.id} already covers this head`);
  }
}

/** Attach a pinned reviewer and replace any approval it supersedes.
 * @param {ServiceDeps & Pick<QueueDeps,'approvals'>} deps - Transaction
 * @param {Row} root - Locked series
 * @param {Job} work - Reviewed job
 * @param {string} id - New review */
export async function attachReview(deps, root, work, id) {
  const data = fromJson(root.review_data, {});
  const replacesApproval =
    root.review_status === 'approved' &&
    data.approvedSha === work.metadata.commit;
  if (
    data.workId !== work.id ||
    !(replacesApproval || activeSeries.includes(root.review_status))
  ) {
    return;
  }
  // Keep the replacement tied to the series even if the owner ended the loop.
  await deps.store.run('UPDATE jobs SET review_root=? WHERE id=?', [
    root.id,
    id,
  ]);
  // A fix still needs verification before the loop adopts its first review.
  if (
    !replacesApproval &&
    (data.reviewId === id || (!data.reviewId && !data.approvalId))
  ) {
    return;
  }
  const answer = await withdrawOwnerRequest(deps, data);
  if (answer) {
    const { reason, message } = endedByOwner(answer);
    delete data.pausedFrom;
    data.reason = reason;
    await transition(deps, toJob(root), 'stopped', { data, message });
    return;
  }
  delete data.approvedSha;
  delete data.ownerDecision;
  delete data.ownerDecisionNeedsReview;
  delete data.triagedBy;
  delete data.triageId;
  delete data.triageFailures;
  delete data.retryAt;
  delete data.contractFailures;
  delete data.followUps;
  data.reviewId = id;
  const paused = root.review_status === 'paused';
  const current = paused ? data.pausedFrom : root.review_status;
  const status = current === 'tie-break' ? current : 'reviewing';
  if (paused) {
    data.pausedFrom = status;
  }
  await transition(deps, toJob(root), paused ? 'paused' : status, { data });
}

/**
 * Match a manually requested review to the exact work of a series.
 * @param {Job} work - Current work
 * @param {{mode?:string,parentId?:string|null,metadata:Record<string,unknown>}} review - Queued or stored review
 * @returns {boolean} Whether the review belongs to this work
 */
export function pinnedTo(work, review) {
  return (
    review.mode === 'ro' &&
    review.parentId === work.id &&
    sha.safeParse(work.metadata.commit).success &&
    review.metadata.reviewCommit === work.metadata.commit
  );
}

/** Start the series in the completion transaction. Managed reviews reach the
 * merge queue through the series decision, even if they finish before adoption.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Leased job
 * @param {JobResult & {round?: Round}} result - Outcome and validated findings
 * @param {number} now - Finish time */
export async function onCompletion(deps, row, result, now) {
  await observePush(deps, row, result);
  if (row.review_root || row.review_status) {
    return;
  }
  if (row.kind === 'review') {
    const parent = await deps.store.get('SELECT * FROM jobs WHERE id=?', [
      row.parent_id,
    ]);
    const eligible = await canEnrollReview(deps, parent, row);
    if (eligible) {
      await enrollReview(deps, row, result, { now, parent });
    }
    return;
  }
  await startWork(deps, row, result);
}

/**
 * Tells whether the merge queue created the job to merge a head.
 *
 * @param {Row} row - Job the merge queue integrates or repairs
 * @returns {boolean} Whether it is a queue job
 */
const queueWork = row =>
  row.created_by === 'merge-queue' &&
  Boolean(fromJson(row.metadata, {}).mergeHead);

/**
 * Tells whether a completed review may start a review loop for its parent.
 *
 * @param {QueueDeps} deps - Queue services
 * @param {Row|undefined} parent - Reviewed work
 * @param {Row} row - Completed review
 * @returns {Promise<boolean>} Whether the review may enroll
 */
async function canEnrollReview(deps, parent, row) {
  // The queue replaces the failed entry itself once its repair is approved.
  if (parent && queueWork(parent)) {
    return false;
  }
  if (!parent?.review_root && !parent?.review_status) {
    return true;
  }
  /** @type {Row|undefined} */
  let root = parent;
  if (parent.review_root) {
    root = await deps.store.get('SELECT * FROM jobs WHERE id=?', [
      parent.review_root,
    ]);
  }
  return root
    ? freshAfterLoop(deps, toJob(root), toJob(parent), toJob(row))
    : false;
}

/** @param {QueueDeps} deps - Queue
 * @param {Row} row - Leased job
 * @param {JobResult} result - Executor outcome */
async function observePush(deps, row, result) {
  if (
    row.branch &&
    result.metadata?.pushed === true &&
    sha.safeParse(result.metadata.commit).success
  ) {
    await cancelPreviousReview(deps, row, result.metadata);
    await dismiss(deps, row.project_id, row.branch, {
      head: String(result.metadata.commit),
    });
  }
}

/**
 * A fix can publish to its own branch while the old review is still queued.
 * Use the parent and pin from enqueue, never a link from the result.
 * @param {QueueDeps} deps - Completion transaction
 * @param {Row} row - Leased job
 * @param {Record<string,unknown>} metadata - Published work */
async function cancelPreviousReview(deps, row, metadata) {
  const { fixOf, fixCommit } = fromJson(row.metadata, {});
  if (
    row.kind !== 'agent' ||
    row.mode !== 'rw' ||
    !row.parent_id ||
    fixOf !== row.parent_id ||
    !sha.safeParse(fixCommit).success ||
    fixCommit === metadata.commit
  ) {
    return;
  }
  const parent = await deps.store.get(
    "SELECT metadata FROM jobs WHERE id=? AND project_id=? AND kind='agent' AND state='succeeded'",
    [row.parent_id, row.project_id]
  );
  const prior = fromJson(parent?.metadata, {});
  if (
    prior.commit === fixCommit &&
    prior.mergeSource &&
    prior.mergeSource === metadata.mergeSource
  ) {
    await cancelReviews(deps, row.project_id, row.parent_id, fixCommit);
  }
}

/** @param {QueueDeps} deps - Queue
 * @param {Row} row - Leased job
 * @param {JobResult} result - Executor outcome */
async function startWork(deps, row, result) {
  if (
    row.mode !== 'rw' ||
    !row.branch ||
    queueWork(row) ||
    !sha.safeParse(result.metadata?.commit).success
  ) {
    return;
  }
  let policy;
  try {
    const project = await deps.projects.get(row.project_id, { idOnly: true });
    policy = await policyFor(deps.settings, project);
  } catch (error) {
    if (
      !(error instanceof z.ZodError) &&
      !(isVespiaryError(error) && error.code === 'E_INVALID')
    ) {
      throw error;
    }
    deps.log.warn(
      { err: error, jobId: row.id },
      'Review settings prevented autopilot from starting'
    );
    return;
  }
  if (policy.enabled) {
    await transition(deps, toJob(row), 'pending', {
      data: {
        workId: row.id,
        history: [],
        round: 1,
        limit: Math.min(policy.maxRounds, policy.maxTotalRounds),
        policy: policy.convergence,
      },
    });
  }
}

/** A fix can leave a protected branch at its reviewed tip. Only a landed
 * branch can also disappear without invalidating the review.
 * @param {ServiceDeps} deps - Transaction
 * @param {Row} root - Series
 * @param {{branch:string,head:string|null}} observed - Ref and its current tip
 * @param {{metadata:Record<string,unknown>,approvedSha?:string}} work - Current work
 * @returns {Promise<boolean>} Whether this observation is expected */
async function expectedObservation(
  { store },
  root,
  { branch, head },
  { metadata: current, approvedSha }
) {
  // A retry reads the starting branch before it can record leftBehindTip.
  if (
    root.review_status === 'approved' &&
    current.pushed === false &&
    current.commit === approvedSha &&
    current.fixBranch === branch &&
    head !== null &&
    current.fixCommit === head
  ) {
    return true;
  }

  const rounds = await store.all(
    "SELECT branch, metadata FROM jobs WHERE (id=? OR review_root=?) AND mode='rw'",
    [root.id, root.id]
  );
  const deleted = head === null && root.review_status === 'approved';
  return rounds.some(row => {
    const { fixBranch, fixCommit, leftBehindTip, landedTip, pullRequest } =
      fromJson(row.metadata, {});
    return (
      (leftBehindTip &&
        fixBranch === branch &&
        leftBehindTip === fixCommit &&
        head === leftBehindTip) ||
      (deleted && row.branch === branch && pullRequest?.state === 'merged') ||
      (landedTip && fixBranch === branch && [null, landedTip].includes(head))
    );
  });
}

/** Invalidate decisions when a published branch moves or disappears. What
 * Vespiary pushed since somebody asked the host is newer than its answer. With
 * the rows locked such a push is seen here.
 * @param {ServiceDeps & Pick<QueueDeps,'approvals'|'cancelJob'>} deps - Transaction
 * @param {string} project - Repository
 * @param {string} branch - Published ref
 * @param {{head:string|null, asked?:Asked}} seen - Observed commit, and when the host was asked for it */
export async function dismiss(deps, project, branch, { head, asked }) {
  const rows = await deps.store.all(
    `SELECT * FROM jobs WHERE id IN (
       SELECT id FROM jobs WHERE project_id=? AND branch=?
       UNION SELECT review_root FROM jobs WHERE project_id=? AND branch=?
     ) AND review_status IN ('approved','needs owner','needs owner decision','reviewing','tie-break','triage','paused','pending') ORDER BY id${forUpdate(deps.store)}`,
    [project, branch, project, branch]
  );
  const late = await pushedSince(deps, asked);
  if (late) {
    return;
  }
  for (const row of rows) {
    const data = fromJson(row.review_data, {});
    const work = await deps.store.get(
      'SELECT branch, metadata, finished_at FROM jobs WHERE id=?',
      [data.workId ?? null]
    );
    const metadata = fromJson(work?.metadata, {});
    if (
      (metadata.pushed !== true && !data.approvedSha) ||
      endedSince(work, asked)
    ) {
      continue;
    }
    const expected = await expectedObservation(
      deps,
      row,
      { branch, head },
      { metadata, approvedSha: data.approvedSha }
    );
    if (!expected && (data.approvedSha ?? metadata.commit) !== head) {
      if (data.workId && metadata.commit) {
        await cancelReviews(deps, project, data.workId, metadata.commit);
      }
      await withdrawOwnerRequest(deps, data);
      delete data.approvedSha;
      delete data.ownerDecision;
      delete data.ownerDecisionNeedsReview;
      delete data.triagedBy;
      await transition(deps, toJob(row), 'superseded', {
        data,
        message: 'Branch moved. Review decision dismissed.',
      });
    }
  }
}

/**
 * Ends the loops of a branch that no longer has what they decided about.
 * @param {ServiceDeps & Pick<QueueDeps,'approvals'> & {queue:{cancel:NonNullable<QueueDeps['cancelJob']>}}} deps - Shared daemon services
 * @returns {(project: string, branch: string, head: string | null, asked?: Asked) => Promise<void>} Takes the project, the ref, its current head and since when the host was asked, to leave alone what was pushed later */
export const observeBranch = deps => (project, branch, head, asked) => {
  const own = { ...deps, cancelJob: deps.queue.cancel };

  return deps.tx.run(() => dismiss(own, project, branch, { head, asked }));
};
