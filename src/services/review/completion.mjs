import { z } from 'zod';

import { conflict, isVespiaryError } from '#core/errors.mjs';

import { toJob } from '../job-model.mjs';
import { enrollReview } from '../merge-policy.mjs';
import { forUpdate, fromJson } from '../utils.mjs';
import { policyFor } from './policy.mjs';
import { activeSeries, transition } from './state.mjs';
import { sha } from './verdict.mjs';

/** @import { Job, QueueDeps, JobResult } from '../types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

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
  if (!sha.safeParse(head).success) {
    return;
  }
  const active = await store.all(
    "SELECT id,metadata FROM jobs WHERE kind='review' AND parent_id=? AND state IN ('queued','leased','running','parked')",
    [id]
  );
  const duplicate = active.find(
    other =>
      other.id !== self && fromJson(other.metadata, {}).reviewCommit === head
  );
  if (duplicate) {
    throw conflict(`Review ${duplicate.id} already covers this head`);
  }
  if (!managed && root && work) {
    const source = toJob(work);
    if (pinnedTo(source, job)) {
      await attachReview(deps, root, source, self);
    }
  }
}

/** Attach a pinned reviewer and replace any approval it supersedes.
 * @param {import('../types.d.ts').ServiceDeps & Pick<QueueDeps,'approvals'>} deps - Transaction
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
  const ownerStopped = await withdrawOwnerRequest(deps, data);
  if (ownerStopped) {
    delete data.pausedFrom;
    await transition(deps, toJob(root), 'stopped', {
      data,
      message: 'Owner decision cancelled, expired or stale.',
    });
    return;
  }
  delete data.approvedSha;
  delete data.ownerDecision;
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

/** Match a manually requested review to the exact work of a series.
 * @param {Job} work - Current work
 * @param {{mode?:string,parentId?:string|null,metadata:Record<string,unknown>}} review - Queued or stored review */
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
 * @param {JobResult} result - Executor outcome
 * @param {number} now - Finish time */
export async function onCompletion(deps, row, result, now) {
  await observePush(deps, row, result);
  if (row.review_root || row.review_status) {
    return;
  }
  if (row.kind === 'review') {
    const parent = await deps.store.get(
      'SELECT review_root,review_status FROM jobs WHERE id=?',
      [row.parent_id]
    );
    if (!parent?.review_root && !parent?.review_status) {
      await enrollReview(deps, row, result, now);
    }
    return;
  }
  await startWork(deps, row, result);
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
    await dismiss(
      deps,
      row.project_id,
      row.branch,
      String(result.metadata.commit)
    );
  }
}

/** @param {QueueDeps} deps - Queue
 * @param {Row} row - Leased job
 * @param {JobResult} result - Executor outcome */
async function startWork(deps, row, result) {
  if (
    row.mode !== 'rw' ||
    !row.branch ||
    (row.created_by === 'merge-queue' &&
      fromJson(row.metadata, {}).mergeHead) ||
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
      data: { workId: row.id, history: [], round: 1, limit: policy.maxRounds },
    });
  }
}

/** Invalidate decisions when a published branch moves or disappears.
 * @param {import('../types.d.ts').ServiceDeps & Pick<QueueDeps,'approvals'>} deps - Transaction
 * @param {string} project - Repository
 * @param {string} branch - Published ref
 * @param {string|null} head - Observed commit */
export async function dismiss(deps, project, branch, head) {
  const rows = await deps.store.all(
    `SELECT * FROM jobs WHERE project_id=? AND branch=? AND review_status IN ('approved','needs owner','needs owner decision','reviewing','tie-break','paused','pending')${forUpdate(deps.store)}`,
    [project, branch]
  );
  for (const row of rows) {
    const data = fromJson(row.review_data, {});
    const work = await deps.store.get('SELECT metadata FROM jobs WHERE id=?', [
      data.workId,
    ]);
    const metadata = fromJson(work?.metadata, {});
    if (metadata.pushed !== true && !data.approvedSha) {
      continue;
    }
    if ((data.approvedSha ?? metadata.commit) !== head) {
      await withdrawOwnerRequest(deps, data);
      delete data.approvedSha;
      delete data.ownerDecision;
      await transition(deps, toJob(row), 'superseded', {
        data,
        message: 'Branch moved. Review decision dismissed.',
      });
    }
  }
}

/** Withdraw an obsolete request or report that the owner decision ended the loop.
 * @param {import('../types.d.ts').ServiceDeps & Pick<QueueDeps,'approvals'>} deps - Transaction
 * @param {Partial<import('./autopilot.mjs').Series>} data - Locked series */
async function withdrawOwnerRequest(deps, data) {
  if (!data.approvalId) {
    return false;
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
    return false;
  }
  return Boolean(approval && approval.state !== 'approved');
}
