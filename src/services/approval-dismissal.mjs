import { hasErrorCode } from '#core/errors.mjs';
import { sqlList } from '#store/sql.mjs';

import {
  askersOf,
  assertAnswersSome,
  isProgram,
  refuseOwnProgram,
} from './approval-decision.mjs';
import { refuseDecider, withCurrentRights } from './approval-rights.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { ApprovalScope, scopesOf } from './approval-decision.mjs' */
/** @import { Approval, ApprovalDecision, ServiceDeps } from './types.d.ts' */

/**
 * Who would dismiss approvals, with the rights of now. Refuses whoever may
 * answer nothing at all.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {Omit<ApprovalDecision, 'approve'>} given - Who it is
 * @returns {ReturnType<typeof withCurrentRights>} The same with their rights
 */
export const dismisserNow = async (deps, given) => {
  const actor = await withCurrentRights(deps, { ...given, approve: false });
  assertAnswersSome(actor, 'dismiss');

  return actor;
};

/**
 * Refuses whoever may not close this approval unanswered: whoever may not
 * answer it, and a program of whoever asked.
 *
 * @param {Approval} approval - The approval
 * @param {ApprovalDecision} actor - Who dismisses it, with the rights of now
 * @param {object} about - What is known of it
 * @param {ApprovalScope} about.scope - Its projects
 * @param {Row} about.row - Who asked
 * @param {Awaited<ReturnType<typeof askersOf>>} about.behind - Whose programs
 * asked
 * @returns {void}
 */
export const refuseDismisser = (approval, actor, { scope, row, behind }) => {
  refuseDecider(approval, actor, scope);
  refuseOwnProgram(row, actor, behind);
};

/**
 * Which approvals `dismiss` would let them close, so that only those are
 * offered.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {readonly Approval[]} approvals - The approvals
 * @param {Omit<ApprovalDecision, 'approve'>} given - Who would dismiss them
 * @param {Awaited<ReturnType<typeof scopesOf>>} scopes - Their projects
 * @returns {Promise<Set<string>>} The ids of those they may
 */
export const mayDismiss = async (deps, approvals, given, scopes) => {
  /** @type {Set<string>} */
  const allowed = new Set();
  let actor;

  try {
    actor = await dismisserNow(deps, given);
  } catch (error) {
    if (!hasErrorCode(error, 'E_FORBIDDEN')) {
      throw error;
    }

    return allowed;
  }

  const ids = approvals.map(({ id }) => id);
  /** @type {Row[]} */
  let rows = [];

  if (isProgram(actor) && ids.length) {
    rows = await deps.store.all(
      `SELECT id, requester_id, escalated_by FROM approvals WHERE id IN ${sqlList(ids)}`,
      ids
    );
  }

  const behind = await askersOf(deps, rows, actor);
  const asked = new Map(rows.map(row => [row.id, row]));

  for (const approval of approvals) {
    const scope = /** @type {ApprovalScope} */ (scopes.get(approval.id));
    const row = asked.get(approval.id) ?? {};

    try {
      refuseDismisser(approval, actor, { scope, row, behind });
      allowed.add(approval.id);
    } catch (error) {
      if (!hasErrorCode(error, 'E_FORBIDDEN')) {
        throw error;
      }
    }
  }

  return allowed;
};
