import { get, toApproval } from './approval-read.mjs';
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

/**
 * Expires every pending approval past its deadline.
 *
 * @param {ApprovalsDeps} deps - The store, transactor and clock
 * @returns {Promise<string[]>} The ids this call expired
 */
export const expireDue = deps =>
  deps.tx.run(async () => {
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
