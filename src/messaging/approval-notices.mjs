import { actorName } from '#core/actors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { cutText } from '#core/text.mjs';
import { mayDecide } from '#services/approval-decision.mjs';
import { DECISION_OVERDUE, isDecision } from '#services/decision-input.mjs';
import { changeNotice } from '#services/landing-notice.mjs';
import { changeOf, isQuoted } from '#web/lib/landing-change.mjs';
import { visibleText } from '#web/lib/visible-text.mjs';

import { hasGroup } from './approval-kinds.mjs';
import { announcement, publicTitle } from './approval-message.mjs';
import { codeSpan } from './approval-text.mjs';
import {
  APPROVAL_BRIEF_CHARS,
  APPROVAL_MESSAGES_NAMESPACE,
  APPROVAL_SHOWN_NAMESPACE,
  ROUTINE_PRESETS,
} from './constants.mjs';
import { enqueueInternal } from './outbox.mjs';
import { oneLine, openPage, plainText, todo } from './style.mjs';

/** @import { ApprovalNoticeOptions } from './options.d.ts' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Approval, Services } from '#services/types.d.ts' */
/** @import { ChannelRuntime, HubDeps, OutboundMessage } from './types.d.ts' */

/** @typedef {{ kind: 'approved' | 'rejected' | 'expired' | 'info', text: string }} Notice */

/** Formats the title separately so masking cannot consume the rest of the notice.
 * @param {string} summary - The original decision title
 * @returns {string} A safe title for chat
 */
export const decisionTitle = summary => {
  const title = plainText(
    summary.replaceAll(/[\s\p{Cc}\p{Z}]+/gu, ' ').replaceAll('`', 'ˋ'),
    ''
  ).trim();
  const shown = title
    ? cutText(visibleText(title), APPROVAL_BRIEF_CHARS, { wrap: codeSpan })
    : 'Untitled decision';
  return scrubText(summary, Infinity) === summary &&
    scrubText(shown, Infinity) === shown
    ? shown
    : 'Title withheld';
};

/** Names the choice and links to the decision. A quoted landing's wording
 * stays on the Approvals page, where it is attributed to the orchestrator.
 * @param {Approval} approval - Decision
 * @param {string|null} publicUrl - Dashboard URL
 * @param {boolean} overdue - Escalating reminder
 * @returns {string} Private text with a dashboard link when available.
 */
export const decisionNotice = (approval, publicUrl, overdue) => {
  const what = overdue ? DECISION_OVERDUE : 'Decision requested';
  const path = `/approvals/${encodeURIComponent(approval.ref)}`;
  const title = isQuoted(approval)
    ? 'Whether to land the reviewed changes'
    : decisionTitle(approval.summary);
  return [
    `${what}: ${title} (\`${approval.ref}\`)`,
    todo(openPage(publicUrl, path, 'Approvals')),
    ...changeNotice(changeOf(approval)),
  ].join('\n');
};

/**
 * Who an approval mentions: everyone who may say yes to it (`mayDecide`), so
 * nobody is asked who could not answer.
 *
 * @param {Services} services - People access
 * @param {Approval} approval - Pending approval
 * @returns {Promise<string[]>} Their IDs
 */
const approvers = async (services, approval) => {
  const scope = await services.approvals.scopeOf(approval);
  const people = await services.people.list();
  return people
    .filter(person => mayDecide(person, approval, scope))
    .map(person => person.id);
};

/**
 * Announces a new approval to everyone who may decide it.
 *
 * @param {HubDeps} deps - Services, hub and clock
 * @param {VespiaryEvent} event - The `approval.requested` event
 * @returns {Promise<void>}
 */
export const announceApproval = async ({ services, hub, clock }, event) => {
  const approval = await services.approvals.get(
    String(event.data.approvalId ?? event.subjectId)
  );

  if (approval.state !== 'pending') {
    return;
  }

  const instance = await services.settings.get('instance');
  const decision = isDecision(approval);
  // What a group post and a digest say.
  const line = `${publicTitle(approval)}\n${todo(
    `review approval \`${approval.ref}\` on the dashboard’s Approvals page before answering.`
  )}`;
  let text;

  if (decision) {
    text = decisionNotice(
      approval,
      instance.publicUrl,
      event.data.reminder === true
    );
  } else {
    const { approvals, channels } = hub.messagingSettings();
    const full = await announcement(services, approval, {
      timezone: instance.timezone,
      now: clock.now(),
      grouped: hasGroup({ channels }),
      ...approvals,
    });
    text = full ?? line;

    // Without a record chat cannot approve. A private send adds its message.
    if (full) {
      await services.kv.set(
        APPROVAL_SHOWN_NAMESPACE,
        approval.id,
        { line, sent: {} },
        { encrypt: true }
      );
    }
  }

  const recipientIds = await approvers(services, approval);

  await enqueueInternal(
    services,
    {
      kind: 'approval',
      category: 'approvals',
      reminder: event.data.reminder === true,
      groupText: decision ? undefined : line,
      text,
      approvalId: approval.id,
      ref: approval.ref,
      recipientIds,
    },
    clock.now()
  );
};

/**
 * Words how an approval ended.
 *
 * @param {VespiaryEvent} event - `approval.decided` or `approval.expired`
 * @returns {Notice} The notice
 */
const outcomeNotice = event => {
  const data = /** @type {Record<string, any>} */ (event.data);
  const ref = `\`${String(data.ref)}\``;

  if (isDecision({ kind: data.kind })) {
    if (event.type === 'approval.expired') {
      return { kind: 'expired', text: `Decision ${ref} expired.` };
    }

    let outcome = data.state === 'cancelled' ? 'withdrawn' : 'answered';
    if (data.dismissed) {
      outcome = 'dismissed';
    }

    return { kind: 'info', text: `Decision ${ref} was ${outcome}.` };
  }
  if (event.type === 'approval.expired') {
    return {
      kind: 'expired',
      text: `Approval ${ref} expired without an answer, so the action was denied.`,
    };
  }

  if (data.state === 'cancelled') {
    return {
      kind: 'info',
      text: `Approval ${ref} was ${data.dismissed ? 'dismissed' : 'withdrawn'}; nothing to answer.`,
    };
  }

  const verdict = data.approved ? 'approved' : 'denied';
  const via = typeof data.via === 'string' ? ` via ${data.via}` : '';

  return {
    kind: data.approved ? 'approved' : 'rejected',
    text: `Approval ${ref} was ${verdict} by ${data.by ? oneLine(actorName(String(data.by))) : 'someone'}${via}.`,
  };
};

/**
 * Tells every channel that carried the approval how it ended, except the one it
 * was answered in: that one has the answer's own acknowledgement already.
 *
 * @param {HubDeps} deps - Services, hub and clock
 * @param {VespiaryEvent} event - `approval.decided` or `approval.expired`
 * @returns {Promise<void>}
 */
export const announceOutcome = async ({ services, hub, clock }, event) => {
  const data = /** @type {Record<string, any>} */ (event.data);
  const via = typeof data.via === 'string' ? data.via : null;
  const decidedIn =
    event.type === 'approval.decided' && via
      ? hub.runtime(via.split(':')[1] ?? '')
      : null;
  const approvalId = String(data.approvalId ?? event.subjectId);
  await services.kv.delete(APPROVAL_SHOWN_NAMESPACE, approvalId);
  const sentTo = await services.kv.get(APPROVAL_MESSAGES_NAMESPACE, approvalId);

  if (!sentTo) {
    return;
  }

  await enqueueInternal(
    services,
    {
      ...outcomeNotice(event),
      category: 'progress',
      presets: [...ROUTINE_PRESETS],
      replyTo: sentTo,
    },
    clock.now(),
    decidedIn ? [`group:${decidedIn.id}`] : []
  );
  await services.kv.delete(APPROVAL_MESSAGES_NAMESPACE, approvalId);
};

/**
 * Remembers which chat message announced an approval, so quotes and reactions
 * on it can answer it. Group messages are also remembered per channel, so the
 * outcome can quote them.
 *
 * @param {Services} services - Approvals and kv
 * @param
 * {{ runtime: ChannelRuntime, message: OutboundMessage, messageId: string, dm: boolean }}
 * sent - The send
 * @returns {Promise<void>}
 */
export const recordApprovalMessage = async (services, sent) => {
  const { runtime, message, messageId, dm } = sent;

  if (message.kind !== 'approval' || !message.ref || !messageId) {
    return;
  }

  const approval = await services.approvals.get(
    message.approvalId ?? message.ref
  );

  await services.approvals.addMessage(approval.id, runtime.id, messageId);

  const record = await services.kv.get(APPROVAL_SHOWN_NAMESPACE, approval.id);

  if (record) {
    await services.kv.set(
      APPROVAL_SHOWN_NAMESPACE,
      approval.id,
      { ...record, sent: { ...record.sent, [runtime.id]: message.text } },
      { encrypt: true }
    );
  }

  if (dm) {
    return;
  }

  const existing = await services.kv.get(
    APPROVAL_MESSAGES_NAMESPACE,
    approval.id
  );

  await services.kv.set(APPROVAL_MESSAGES_NAMESPACE, approval.id, {
    ...existing,
    [runtime.id]: messageId,
  });
};
