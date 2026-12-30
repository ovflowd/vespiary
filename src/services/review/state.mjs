import { fromJson, toJson } from '#store/columns.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

import { createAuditService } from '../audit.mjs';
import { limitFor } from './rounds.mjs';

/** @import {ServiceDeps,Job,QueueDeps,SqlCondition} from '../types.d.ts' */
/** @import { Context, Series } from './autopilot.mjs' */
/** @import { Enrollment } from '#git/queue/types.d.ts' */

/** The loop goes on from these by itself. */
const automatic = ['tie-break', 'triage', 'pending', 'reviewing', 'fixing'];
export const waiting = [...automatic, 'needs owner', 'needs owner decision'];
export const resumable = ['paused', 'fix failed', 'review cancelled'];
export const activeSeries = [...waiting, ...resumable];
export const manualReviewStatuses = [
  'stopped',
  'blocked',
  'superseded',
  'stuck',
];

/** Recover the cutoff for a loop ended by a daemon that did not write it.
 * @param {ServiceDeps} deps - Services
 * @param {string} id - Series root
 * @returns {Promise<number | null>} Time from which a manual review counts,
 * null while the loop runs. */
export function manualCutoff({ store, tx }, id) {
  return tx.run(async () => {
    const root = await store.get(
      `SELECT review_status,review_cutoff_at,updated_at FROM jobs WHERE id=?${forUpdate(store)}`,
      [id]
    );
    if (!root || !manualReviewStatuses.includes(root.review_status)) {
      return null;
    }
    if (root.review_cutoff_at !== null) {
      return Number(root.review_cutoff_at);
    }

    const status =
      store.driver === 'postgres'
        ? "data->>'status'"
        : "json_extract(data, '$.status')";
    const recorded = await store.get(
      `SELECT COALESCE(
        (SELECT MAX(at) FROM audit WHERE target=? AND action='review.transition' AND ${status}=?),
        (SELECT MAX(at) FROM events WHERE subject_kind='job' AND subject_id=? AND type='job.review' AND ${status}=?)
      ) AS cutoff`,
      [id, root.review_status, id, root.review_status]
    );
    const cutoff = recorded?.cutoff ?? null;
    if (cutoff === null) {
      return Number(root.updated_at);
    }
    await store.run('UPDATE jobs SET review_cutoff_at=? WHERE id=?', [
      cutoff,
      id,
    ]);
    return Number(cutoff);
  });
}

/** Automatic triage alone cannot authorize queue enrollment.
 * @param {string} status - Transition
 * @param {Partial<Series>} [data] - Current rounds
 * @returns {boolean} Whether the latest verdict approves the work. */
const canLand = (status, data) =>
  status === 'approved' &&
  (data?.ownerDecision
    ? !data.ownerDecisionNeedsReview
    : data?.history?.at(-1)?.verdict === 'APPROVED');

/** @param {string} status - Transition
 * @param {Partial<Series>} [data] - Current rounds
 * @param {boolean} [settled] - Whether nobody has to do anything
 * @returns {{ level: string, sha: string | undefined, cta: string | undefined,
 * details: { message: string | undefined, rounds: { head: string, reviewId:
 * string, verdict: string, blockers: number, minors: number }[] | undefined }
 * }} Fields the notification shows for this state. */
function reviewDetails(status, data, settled) {
  const decision = status.startsWith('needs owner');
  let cta;
  if (decision) {
    cta = 'Decide';
  } else if (canLand(status, data)) {
    cta = 'Land';
  } else if (!settled && !automatic.includes(status)) {
    cta = refusedReview(status, data) ? 'Review again' : 'Review';
  }
  return {
    level: cta && cta !== 'Land' ? 'warn' : 'info',
    sha: status === 'approved' ? data?.approvedSha : undefined,
    cta,
    details: {
      message: data?.reason,
      rounds:
        decision || status === 'stuck'
          ? data?.history?.map(
              ({ head, reviewId, verdict, blockers, minors }) => ({
                head,
                reviewId,
                verdict,
                blockers: blockers.length,
                minors: minors.length,
              })
            )
          : undefined,
    },
  };
}

/** Persist a series transition in the same transaction as the queue change.
 * @param {ServiceDeps} deps - Services
 * @param {Pick<Job,'id'|'projectId'|'title'>} root - Locked work
 * @param {string} status - New state
 * @param {{data?:Partial<Series>,message?:string,settled?:boolean,cutoff?:number|null}} [options] - Round data, notification and since when manual reviews count, if not from now */
export async function transition(
  deps,
  root,
  status,
  { data, message, settled, cutoff } = {}
) {
  const now = deps.clock.now();
  await deps.store.run(
    'UPDATE jobs SET review_status=?, review_data=COALESCE(?,review_data), review_cutoff_at=?, updated_at=? WHERE id=?',
    [
      status,
      data ? toJson(data) : null,
      manualReviewStatuses.includes(status) ? (cutoff ?? now) : null,
      now,
      root.id,
    ]
  );
  const subject = { kind: 'job', id: root.id };
  const fields = transitionData(root, status, data);
  await createAuditService(deps).record({
    actor: 'review-autopilot',
    via: 'daemon',
    action: 'review.transition',
    target: root.id,
    data: fields,
  });
  await deps.tx.append('job.review', subject, fields);
  if (message) {
    await deps.tx.append('alert', subject, {
      ...fields,
      kind: 'review.autopilot',
      text: message,
      subjectTitle: root.title,
      ...reviewDetails(status, data, settled),
    });
  }
}

/** @param {Pick<Job,'id'|'projectId'>} root - Work item
 * @param {string} status - New state
 * @param {Partial<Series>} [data] - Recorded decision
 * @returns {{ jobId: string, projectId: string, status: string, round?: number,
 * workId?: string, reviewId?: string, approvalId?: string, policy?: 'strict' |
 * 'converge', triageId?: string, reason?: string, triagedBy?: string, verdict?:
 * string, blockerCount?: number }} Event payload of the change. */
function transitionData(root, status, data) {
  const round = data?.history?.at(-1);
  return {
    jobId: root.id,
    projectId: root.projectId,
    status,
    round: data?.round,
    workId: data?.workId,
    reviewId: data?.reviewId,
    approvalId: data?.approvalId,
    policy: data?.policy,
    triageId: data?.triageId,
    reason: data?.reason,
    triagedBy: data?.triagedBy,
    verdict: round?.verdict,
    blockerCount: round?.blockers.length,
  };
}

// A manual review can finish before the daemon attaches it to the series.
/** @type {SqlCondition} */
export const outsideReview = [
  `NOT EXISTS (
    SELECT 1 FROM jobs root WHERE root.review_status IN ${sqlList(activeSeries)}
    AND (root.id=jobs.id OR root.id=jobs.review_root OR
      (jobs.kind='review' AND root.id IN (
        jobs.parent_id, (SELECT review_root FROM jobs parent WHERE parent.id=jobs.parent_id)
      )))
  )`,
  ...activeSeries,
];

/** @param {Context} ctx - Locked series
 * @param {string} status - New state
 * @param {string} [message] - Owner notification
 * @param {boolean} [settled] - Whether nobody has to do anything
 * @returns {ReturnType<typeof transition>} Settles once the new state is
 * stored. */
export async function save(
  { deps, root, data, policy },
  status,
  message,
  settled
) {
  if (status === 'stopped') {
    await withdrawOwnerRequest(deps, data);
  }
  if (['stuck', 'stopped'].includes(status) && message) {
    data.reason = message;
  }
  data.policy = policy.convergence;
  data.limit = limitFor(data, policy);
  data.round =
    data.history.filter(r => r.reviewedSha).length +
    Number(['reviewing', 'tie-break'].includes(status));
  return transition(deps, root, status, { data, message, settled });
}

/** Resolve a deferred notification only for the same approved series.
 * @param {ServiceDeps} deps - Review storage
 * @param {Enrollment} request - Enrollment pinned to a review and head
 * @param {string} [reason] - Why pickup failed */
export async function finishEnrollment(deps, request, reason) {
  const { store, tx } = deps;
  await tx.run(async () => {
    const row = await store.get(
      `SELECT id,project_id,title,review_data FROM jobs WHERE project_id=? AND review_status='approved'
       AND id=(SELECT COALESCE(review_root,id) FROM jobs WHERE id=?)${forUpdate(store)}`,
      [request.project, request.id]
    );
    if (!row) {
      return;
    }
    /** @type {Partial<Series>} */
    const data = fromJson(row.review_data, {});
    if (
      data.pendingTargetReview !== request.review ||
      data.workId !== request.id ||
      data.approvedSha !== request.head
    ) {
      return;
    }
    delete data.pendingTargetReview;
    data.reason = reason;
    const prefix = data.triagedBy
      ? 'Automatically approved after independent release triage. '
      : '';
    const root = { id: row.id, projectId: row.project_id, title: row.title };
    await transition(deps, root, 'approved', {
      data,
      message: reason ? undefined : `${prefix}Ready to land`,
    });
  });
}

/** Check a manual replacement against the latest ended loop and its exact checkout.
 * @param {ServiceDeps} deps - Job and audit storage
 * @param {Job} root - Series root
 * @param {Job} work - Work to land
 * @param {Job} review - Candidate review
 * @returns {Promise<boolean>} Whether the review is a newer manual one of
 * exactly this commit. */
export async function freshAfterLoop(deps, root, work, review) {
  const pilot = root.autopilot;
  if (
    !pilot ||
    !manualReviewStatuses.includes(pilot.status ?? '') ||
    review.autopilot ||
    review.projectId !== work.projectId ||
    review.mode !== 'ro' ||
    review.parentId !== work.id ||
    review.metadata.reviewCommit !== work.metadata.commit
  ) {
    return false;
  }
  let cutoff = pilot.reviewCutoffAt;
  if (typeof cutoff !== 'number') {
    cutoff = await manualCutoff(deps, root.id);
  }
  return cutoff !== null && review.createdAt >= cutoff;
}

/** Whoever refused or withdrew the question knows that the loop stops, so only
 * an expired one is worth an alert.
 * @param {string} state - State of a question that was not approved
 * @returns {{reason:string,message?:string}} Why the loop stopped, and the alert about it */
export function endedByOwner(state) {
  if (state === 'denied') {
    return { reason: 'The owner stopped this review series.' };
  }
  if (state === 'cancelled') {
    return { reason: 'The question to the owner was withdrawn.' };
  }
  const reason = 'The question to the owner expired.';
  return { reason, message: reason };
}

/** Withdraw an obsolete request or report how the owner decision ended the loop.
 * @param {ServiceDeps & Pick<QueueDeps,'approvals'>} deps - Transaction
 * @param {Partial<Series>} data - Locked series
 * @returns {Promise<string|undefined>} State of a question that ended without an approval */
export async function withdrawOwnerRequest(deps, data) {
  if (!data.approvalId) {
    return;
  }
  const approval = await deps.store.get(
    `SELECT id,state,expires_at FROM approvals WHERE id=?${forUpdate(deps.store)}`,
    [data.approvalId]
  );
  delete data.approvalId;
  delete data.reason;
  if (
    approval?.state === 'pending' &&
    Number(approval.expires_at) > deps.clock.now()
  ) {
    await deps.approvals.cancel(approval.id, { by: 'review-autopilot' });
    return;
  }
  return approval?.state === 'approved' ? undefined : approval?.state;
}

/** Release the queue slot before replacing an exhausted attempt or ending its series.
 * @param {Context} ctx - Locked work
 * @param {Job} job - Exhausted attempt */
export async function retireParked({ deps }, job) {
  if (job.state === 'parked') {
    await deps.queue.cancel(job.id, {
      by: 'review-autopilot',
      reason: 'Continuation attempts exhausted',
    });
  }
}

/** @param {Series} data - Review attempt counters */
export function resetFailures(data) {
  data.failures = 0;
  delete data.contractFailures;
  delete data.retryAt;
}

/** @param {string} status - Loop phase
 * @param {Partial<Series>} [data] - Last transition
 * @returns {boolean} Whether a fresh review can replace a refused report */
export const refusedReview = (status, data) =>
  status === 'stuck' &&
  Boolean(data?.reason?.startsWith('Review report refused'));
