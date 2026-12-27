import { sqlList } from '#store/sql.mjs';

import { toApproval } from './approval-read.mjs';
import { DECISION_KIND } from './constants.mjs';
import { decisionDetail } from './decisions.mjs';

/** @import { ServiceDeps, Approval } from './types.d.ts' */

/** Read durable answers for the requesting orchestrator, including after failover.
 * @param {Pick<ServiceDeps, 'store'>} deps - Approval store
 * @param {string} actor - Orchestrator identity
 * @returns {Promise<{ ref: string, summary: string, state: Approval['state'],
 * choice: string | undefined, note: string | undefined, workRef: string |
 * undefined, decision: boolean, dismissed?: boolean }[]>} Up to 20 answers not yet delivered, oldest
 * first.
 */
export const decisionAnswers = async ({ store }, actor) => {
  const rows = await store.all(
    `SELECT * FROM approvals WHERE kind = ? AND COALESCE(decision_recipient, requested_by) = ? AND state <> 'pending'
      AND decision_woken_at IS NULL ORDER BY decided_at, id LIMIT 20`,
    [DECISION_KIND, actor]
  );
  return rows.map(row => {
    const approval = toApproval(row);
    const { choice, note, work_ref } = decisionDetail(approval);
    return {
      ref: approval.ref,
      summary: approval.summary,
      state: approval.state,
      choice,
      note,
      workRef: work_ref,
      decision: true,
      ...(approval.dismissed && { dismissed: true }),
    };
  });
};

/** @param {ServiceDeps} deps - Approval store and clock
 * @param {string} actor - Orchestrator identity
 * @param {string[]} refs - Successfully delivered references */
export const recordDecisionWake = async ({ store, clock }, actor, refs) => {
  if (refs.length) {
    await store.run(
      `UPDATE approvals SET decision_woken_at = ? WHERE kind = ? AND COALESCE(decision_recipient, requested_by) = ?
       AND decision_woken_at IS NULL AND state <> 'pending' AND ref IN ${sqlList(refs)}`,
      [clock.now(), DECISION_KIND, actor, ...refs]
    );
  }
};
