import { allows, answerRule, howOf } from '#access/answers.mjs';
import { forbidden } from '#core/errors.mjs';

import { choiceOf } from './decision-result.mjs';

/**
 * How an approval was answered: what the record keeps, and whether a yes
 * counts.
 */

/** @import { Approval, ApprovalDecision, ApprovalsDeps } from './types.d.ts' */

/**
 * @param {Approval} approval - The pending approval
 * @param {ApprovalDecision} decision - The decision
 * @returns {Approval['detail']} What the decided approval keeps
 */
export const decidedDetail = ({ kind, detail }, decision) =>
  kind === 'approval'
    ? {
        ...detail,
        choice: decision.approve
          ? (decision.reviewChoice ?? 'another')
          : 'cancel',
        ...(decision.via === 'web' &&
          decision.passkeyConfirmed && { passkeyConfirmed: true }),
        ...(decision.via === 'token' && decision.named && { namedRef: true }),
      }
    : detail;

/**
 * @param {ApprovalDecision} decision - The decision
 * @returns {NonNullable<Approval['answered']> & { token?: string }} How it was
 * given, and by whom
 */
export const answeredBy = decision => ({
  how: howOf(decision),
  ...(decision.personId && { person: decision.personId }),
  ...(decision.tokenId && { token: decision.tokenId }),
});

/**
 * Refuses a yes that arrived in a way that does not count for this request.
 *
 * @param {Approval} approval - The pending approval
 * @param {ApprovalDecision} decision - The decision
 */
export const assertWayCounts = (approval, decision) => {
  if (!decision.approve) {
    return;
  }

  // What a chosen option refuses itself says more.
  choiceOf(approval, decision);

  const rule = answerRule(approval, decision);

  if (allows(rule, howOf(decision))) {
    return;
  }

  throw forbidden(
    rule.line
      ? `${approval.ref} needs your passkey. Do it on the dashboard, under Approvals`
      : `${approval.ref} cannot be approved this way`
  );
};

/**
 * Whether a recorded yes still counts, for whoever carries it out. It does not
 * check the rights of who gave it again: `decide` checked them.
 *
 * @param {ApprovalsDeps} _deps - Unused
 * @param {Approval} approval - The approval
 * @returns {{ ok: boolean, reason?: string }} Whether it does, and why not
 */
export const answerStands = (_deps, approval) => {
  const { ref, state, answered, detail } = approval;

  if (state !== 'approved') {
    return { ok: false, reason: `${ref} is ${state}` };
  }

  const choice = /** @type {any} */ (detail.choice);
  const rule = answerRule(approval, { reviewChoice: choice, option: choice });

  if (answered ? allows(rule, answered.how) : rule.legacy) {
    return { ok: true };
  }

  return {
    ok: false,
    reason: `${ref} was not approved in a way that counts for it`,
  };
};

/**
 * @param {Pick<ApprovalsDeps, 'store'>} deps - The store
 * @param {Pick<Approval, 'id'>} approval - One a token answered
 * @returns {Promise<boolean>} Whether that token was revoked since, or is gone:
 * revoking a stolen token takes its yes back. Expiry does not.
 */
export const tokenRevoked = async ({ store }, { id }) => {
  const row = await store.get(
    `SELECT t.revoked FROM approvals a
       LEFT JOIN api_tokens t ON t.id = a.answered ->> 'token'
      WHERE a.id = ?`,
    [id]
  );

  return row?.revoked !== 0;
};
