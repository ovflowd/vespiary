import { ApprovalKind } from '../../components/approval-card.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { api } from '../../lib/api.mjs';
import { approvalEffect } from '../../lib/approvals.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { ApprovalFacts, Decision } from '../../components/approval-card.mjs' */

/** What the toast says after each decision. */
const DECIDED = { approve: 'approved', deny: 'denied', cancel: 'withdrawn' };

/**
 * Asks before approving, with what approving does: an approval cannot be
 * taken back, and the button is one click from Deny.
 *
 * @param {any} approval - The approval
 * @param {ApprovalFacts} facts - What else is known about it
 * @returns {Promise<boolean>} True when confirmed
 */
const confirmApprove = (approval, facts) => {
  const effect = approvalEffect(approval, facts);

  return confirmAction({
    title: `Approve ${approval.ref}?`,
    body: html`<p>
        <strong><${ApprovalKind} kind=${approval.kind} />.</strong>
        ${effect.text}
      </p>
      <p class="muted small">An approval can’t be taken back.</p>`,
    confirmLabel: 'Approve',
    danger: effect.tone === 'danger',
  });
};

/**
 * Asks before withdrawing.
 *
 * @param {any} approval - The approval
 * @returns {Promise<boolean>} True when confirmed
 */
const confirmWithdraw = approval =>
  confirmAction({
    title: `Withdraw approval ${approval.ref}?`,
    body: 'The requester is told it was cancelled, which it treats like a denial.',
    confirmLabel: 'Withdraw',
    danger: true,
  });

/**
 * Whether a decision may go ahead: approving and withdrawing ask first,
 * denying (the safe answer) does not.
 *
 * @param {any} approval - The approval
 * @param {Decision} decision - The decision
 * @param {ApprovalFacts} facts - What else is known about it
 * @returns {Promise<boolean>} False when the user backed out
 */
const confirmed = (approval, decision, facts) => {
  if (decision === 'approve') {
    return confirmApprove(approval, facts);
  }

  return decision === 'cancel'
    ? confirmWithdraw(approval)
    : Promise.resolve(true);
};

/**
 * Approves, denies or withdraws an approval, then says so in a toast.
 *
 * @param {any} approval - The approval
 * @param {Decision} decision - The decision
 * @param {ApprovalFacts} [facts] - What else is known about it, for the
 * confirmation
 * @returns {Promise<boolean>} False when the user backed out
 */
export const decideApproval = async (approval, decision, facts = {}) => {
  const ok = await confirmed(approval, decision, facts);
  if (!ok) {
    return false;
  }

  const ref = encodeURIComponent(approval.ref);
  if (decision === 'approve') {
    await api.post(`/approvals/${ref}/approve`, {});
  } else if (decision === 'deny') {
    await api.post(`/approvals/${ref}/deny`, {});
  } else {
    await api.post(`/approvals/${ref}/cancel`, {});
  }

  toast(`${approval.ref} ${DECIDED[decision]}.`, 'ok');

  return true;
};
