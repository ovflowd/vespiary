import { toJson } from '#store/columns.mjs';

import { get, toApproval } from './approval-read.mjs';
import {
  FINISHED_STATES,
  JOB_BOUND_KINDS,
  SYSTEM_APPROVAL_KINDS,
} from './constants.mjs';
import { isDecision } from './decision-input.mjs';
import { applyChoice } from './decision-result.mjs';
import { decisionDetail, remindDecisions } from './decisions.mjs';
import { settleRequest } from './request-thread.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { ApprovalsDeps, Approval } from './types.d.ts' */

/**
 * Expires a pending approval.
 *
 * @param {ApprovalsDeps} deps - The store, transactor and clock
 * @param {Row | Approval} row - The approval's row
 * @returns {Promise<boolean>} Whether this call expired it
 */
export const expireRow = async (deps, row) => {
  const { store, tx, clock } = deps;
  const result = await store.run(
    "UPDATE approvals SET state = 'expired', decided_at = ?, decision_key = NULL WHERE id = ? AND state = 'pending'",
    [clock.now(), row.id]
  );

  if (result.changes === 0) {
    return false;
  }

  const approval =
    'expiresAt' in row ? /** @type {Approval} */ (row) : toApproval(row);
  const option = isDecision(approval) ? decisionDetail(approval).default : null;
  const answer = option ? { option } : null;
  await settleRequest(deps, row.ref, 'expired', {
    by: 'Vespiary',
    choice: answer,
  });
  if (isDecision(approval)) {
    await applyChoice(deps, approval, answer, {
      by: 'Vespiary',
      via: 'expiry',
    });
  }
  await tx.append(
    'approval.expired',
    { kind: 'approval', id: row.id },
    {
      approvalId: row.id,
      ref: row.ref,
      kind: row.kind,
      ...(option && { option }),
    }
  );

  return true;
};

/** @param {readonly string[]} values - Bound values
 * @returns {string} One SQL placeholder for each */
const marks = values => values.map(() => '?').join(', ');

/**
 * Withdraws the questions of jobs that have ended, which nobody is left to act
 * on. A question is the job's own when its kind only means something while
 * the job runs, or the job's token or id asked it. Kinds Vespiary acts on
 * later, such as a write back or a review decision, stay open.
 *
 * @param {ApprovalsDeps} deps - The store, transactor and clock
 */
const withdrawEndedJobs = async deps => {
  const { store, tx, clock } = deps;
  const rows = await store.all(
    `SELECT a.* FROM approvals a LEFT JOIN jobs j ON j.id = a.job_id
      WHERE a.state = 'pending' AND a.job_id IS NOT NULL
        AND (j.id IS NULL OR j.state IN (${marks(FINISHED_STATES)}))
        AND (a.kind IN (${marks(JOB_BOUND_KINDS)})
          OR (a.kind NOT IN (${marks(SYSTEM_APPROVAL_KINDS)})
            AND (a.requested_by = a.job_id OR a.requester_id IN
              (SELECT t.id FROM api_tokens t WHERE t.scope = 'job:' || a.job_id))))`,
    [...FINISHED_STATES, ...JOB_BOUND_KINDS, ...SYSTEM_APPROVAL_KINDS]
  );
  for (const row of rows) {
    const approval = toApproval(row);
    const withdrawn =
      'The job that asked has ended, so nothing waits for this.';
    const { changes } = await store.run(
      "UPDATE approvals SET state = 'cancelled', decided_by = 'Vespiary', decided_at = ?, detail = ?, decision_key = NULL WHERE id = ? AND state = 'pending'",
      [clock.now(), toJson({ ...approval.detail, withdrawn }), approval.id]
    );
    if (!changes) {
      continue;
    }
    await settleRequest(deps, approval.ref, 'cancelled', { by: 'Vespiary' });
    await tx.append(
      'approval.decided',
      { kind: 'approval', id: approval.id },
      {
        approvalId: approval.id,
        ref: approval.ref,
        kind: approval.kind,
        approved: false,
        state: 'cancelled',
        by: 'Vespiary',
        jobId: approval.jobId,
      }
    );
  }
};

/**
 * Expires every pending approval past its deadline, and withdraws those of
 * jobs that ended.
 *
 * @param {ApprovalsDeps} deps - The store, transactor and clock
 * @returns {Promise<string[]>} The ids this call expired
 */
export const expireDue = deps =>
  deps.tx.run(async () => {
    await withdrawEndedJobs(deps);
    await remindDecisions(deps);
    const rows = await deps.store.all(
      "SELECT * FROM approvals WHERE state = 'pending' AND expires_at <= ?",
      [deps.clock.now()]
    );
    /** @type {string[]} */
    const expired = [];

    for (const row of rows) {
      const done = await expireRow(deps, row);

      if (done) {
        expired.push(row.id);
      }
    }

    return expired;
  });

/**
 * Resolves once the approval leaves `pending`, or with it still pending
 * after `timeoutMs`. Wakes on the local bus and also polls the row, so a
 * decision taken on another node is seen without the event tail.
 *
 * @param {ApprovalsDeps} deps - The store, transactor, clock, event bus and
 * poll interval
 * @param {string} idOrRef - The id or ref
 * @param {number} timeoutMs - How long to wait at most
 * @returns {Promise<Approval>} The approval as last read
 */
export const waitFor = async (deps, idOrRef, timeoutMs) => {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let approval = await get(deps, idOrRef);

  while (approval.state === 'pending') {
    if (approval.expiresAt <= deps.clock.now()) {
      await expireDue(deps);
      approval = await get(deps, approval.id);
      break;
    }

    const remaining = deadline - Date.now();

    if (remaining <= 0) {
      break;
    }

    const target = approval.id;

    await deps.events.waitFor(
      'approval.*',
      event =>
        event.subjectId === target && event.type !== 'approval.requested',
      Math.min(deps.pollMs, remaining)
    );
    approval = await get(deps, target);
  }

  return approval;
};
