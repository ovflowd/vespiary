import { ApprovalKind } from '../../components/approval-card.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { ClampedMarkdown } from '../../components/markdown.mjs';
import { api } from '../../lib/api.mjs';
import {
  approvalEffect,
  summaryVoice,
  vespiaryWorded,
} from '../../lib/approvals.mjs';
import { html } from '../../lib/html.mjs';
import { authState, signIn } from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { ApprovalFacts, Decision } from '../../components/approval-card.mjs' */

/** @import { Markup } from '../../types.d.ts' */

/** What the toast says after each decision. */
const DECIDED = {
  three: 'extended by three rounds',
  sweep: 'approved for a class sweep',
  land: 'findings accepted',
  approve: 'approved',
  deny: 'denied',
  cancel: 'withdrawn',
};

/** @param {{summary:string}} props - What the requester wrote
 * @returns {Markup} The text, a long one behind a button, so that the dialog
 * opens at its start */
const Summary = ({ summary }) =>
  html`<div>
    <${ClampedMarkdown} body=${summary} openRouteLinksInNewTab />
  </div>`;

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
        <strong><${ApprovalKind} kind=${approval.kind} /></strong>
      </p>
      ${
        !vespiaryWorded(approval.kind) &&
        html`<div>
          <p class="eyebrow">${summaryVoice(approval.kind)}</p>
          <${Summary} summary=${approval.summary} />
        </div>`
      }
      <p>${effect.text}</p>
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
 * Whether the person confirmed the decision.
 *
 * @param {any} approval - The approval
 * @param {Decision} decision - The decision
 * @param {ApprovalFacts} facts - What else is known about it
 * @returns {Promise<boolean>} False when the user backed out
 */
const confirmed = (approval, decision, facts) => {
  if (decision === 'three') {
    return confirmAction({
      title: `Allow three more rounds for ${approval.ref}?`,
      body: 'The review loop will resume automatically.',
      confirmLabel: 'Three more rounds',
    });
  }
  if (decision === 'approve') {
    return confirmApprove(approval, facts);
  }
  if (decision === 'sweep') {
    return confirmAction({
      title: 'Authorize a class sweep?',
      confirmLabel: 'Class sweep',
    });
  }
  if (decision === 'land') {
    return confirmAction({
      title: `Accept the findings on ${approval.detail.head}?`,
      body: 'Accept the outstanding findings on this exact commit and record the minor ones as follow-ups. The merge queue still needs a fresh approved review of it.',
      confirmLabel: 'Accept findings',
      danger: true,
    });
  }

  return decision === 'cancel'
    ? confirmWithdraw(approval)
    : confirmAction({
        title: `Deny ${approval.ref}?`,
        body: html`<${Summary} summary=${approval.summary} />`,
        confirmLabel: 'Deny',
      });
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
  if (decision === 'land' || decision === 'three' || decision === 'sweep') {
    await api.post(`/approvals/${ref}/approve`, {
      confirm: approval.ref,
      reviewChoice: decision,
    });
  } else if (decision === 'approve') {
    // An owner's own upgrade needs a sign-in newer than the request.
    if (
      approval.kind === 'updates.system' &&
      approval.requesterPersonId &&
      approval.requesterPersonId === authState.value?.user?.person?.id
    ) {
      await signIn();
    }
    await api.post(`/approvals/${ref}/approve`, { confirm: approval.ref });
  } else if (decision === 'deny') {
    await api.post(`/approvals/${ref}/deny`, { confirm: approval.ref });
  } else {
    await api.post(`/approvals/${ref}/cancel`, {});
  }

  toast(`${approval.ref} ${DECIDED[decision]}.`, 'ok');

  return true;
};
