import { approvalAction, dashboardPlace } from '#access/sensitive.mjs';
import { actorName } from '#core/actors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { cutMark, cutText } from '#core/text.mjs';
import { mayDecide } from '#services/approval-decision.mjs';
import { LACKS_CHANGE, lacksChange } from '#services/approval-input.mjs';
import { DECISION_OVERDUE, isDecision } from '#services/decision-input.mjs';
import { changeNotice } from '#services/landing-notice.mjs';
import { senderById } from '#web/lib/actors.mjs';
import { isGateEdit } from '#web/lib/file-edits.mjs';
import { changeOf, isQuoted } from '#web/lib/landing-change.mjs';
import { visibleText } from '#web/lib/visible-text.mjs';

import { fitsOneMessage, holdsAll, LISTED_DETAILS } from './approval-shown.mjs';
import { promptPlace } from './approval-text.mjs';
import {
  APPROVAL_DETAIL_SHOWN,
  APPROVAL_MESSAGES_NAMESPACE,
  NAMED_ARGUMENTS,
  ROUTINE_PRESETS,
  SUMMARY_CHARS,
  THUMBS_DOWN,
  THUMBS_UP,
} from './constants.mjs';
import { enqueueInternal } from './outbox.mjs';
import { short } from './progress-lines.mjs';
import { deadline, openPage, plainText, todo } from './style.mjs';

/** @import { ApprovalNoticeOptions } from './options.d.ts' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Approval, Services } from '#services/types.d.ts' */
/** @import { ChannelRuntime, HubDeps, OutboundMessage } from './types.d.ts' */

/** @typedef {{ kind: 'approved' | 'rejected' | 'expired' | 'info', text: string }} Notice */

/**
 * @typedef {object} Shown
 * @property {string} label - What it is
 * @property {string} text - What chat shows of it, on one line
 * @property {string} [more] - What else a yes allows, in Vespiary's words
 * @property {string} [args] - The line on a tool call's arguments
 * @property {boolean} [hides] - Whether some of it cannot be seen here
 */

/**
 * @param {string} text - Text without a backtick
 * @returns {string} A Markdown code span.
 */
const codeSpan = text => `\`${text}\``;

/**
 * Shows an approval detail as a code span. A backtick would end the span early
 * (chat markup has no escape for it), so it becomes a look-alike; a cut is
 * spelled out, so nobody approves a command believing they saw all of it.
 *
 * @param {unknown} value - The detail
 * @returns {string} The detail as a code span
 */
const detailValue = value => {
  const text = (
    typeof value === 'string' ? value : JSON.stringify(value)
  ).replaceAll('`', 'ˋ');

  return cutText(text, APPROVAL_DETAIL_SHOWN, { wrap: codeSpan });
};

/**
 * An approval's summary as chat shows it: whole when it fits, else cut after
 * its last line that does, so no code span in it is left open.
 *
 * @param {string} summary - The summary
 * @returns {string} What chat shows
 */
const chatSummary = summary => {
  if (summary.length <= SUMMARY_CHARS) {
    return summary;
  }

  const end = summary.lastIndexOf('\n', SUMMARY_CHARS - 2);

  return end > 0
    ? `${summary.slice(0, end)}\n${cutMark(summary.length - end).trim()}`
    : cutText(summary, SUMMARY_CHARS);
};

/** An argument name chat may show: a few short words of letters, which holds
 * no value and no markup. */
const PLAIN_NAME = /^[a-z]{1,12}(?:[A-Z_][a-z]{1,12}){0,2}$/;

/**
 * What chat says of a tool call's arguments: their names where those are
 * plain, and never a value, which can hold a secret in any shape.
 *
 * @param {unknown} args - The call's arguments
 * @returns {string | undefined} The line, or undefined for a call without any
 */
const argumentLine = args => {
  const names =
    args && typeof args === 'object' && !Array.isArray(args)
      ? Object.keys(args)
      : null;
  if (names?.length === 0) {
    return undefined;
  }

  const plain = (names ?? [])
    .filter(name => PLAIN_NAME.test(name))
    .slice(0, NAMED_ARGUMENTS);
  if (plain.length === 0) {
    return '- arguments: not shown in chat';
  }

  const others = plain.length < (names?.length ?? 0) ? ' and others' : '';

  return `- arguments, without their values: ${plain.map(codeSpan).join(', ')}${others}`;
};

/**
 * What a yes would let run, for the kinds that carry it: a command, a file edit
 * without its change, or one call of an MCP server's tool, without the values of
 * its arguments.
 *
 * @param {Approval} approval - The approval
 * @returns {Shown | null} What to show, or null for any other approval
 */
const shownAction = approval => {
  const { kind, detail } = approval;

  if (isGateEdit(approval)) {
    // The change can hold a secret that masking does not know, so chat names
    // the file only, and nobody approves what chat did not show.
    return {
      label: 'file edit',
      text: String(detail.command ?? detail.tool),
      args: '- the change is not shown in chat',
      hides: true,
    };
  }
  if (typeof detail.command === 'string') {
    return { label: 'command', text: detail.command };
  }
  // A server itself is a request of the same kind, without a tool.
  if (kind !== 'mcp-server' || detail.tool === undefined) {
    return null;
  }

  const call = `${detail.server}.${detail.tool}`;
  const text = visibleText(call);
  const args = argumentLine(detail.arguments);

  return {
    label: 'tool call',
    text,
    args,
    hides: text !== call || args !== undefined,
    ...(detail.policy === 'once' && {
      more: 'and every later call of this tool in this job, with any arguments',
    }),
  };
};

/**
 * @param {Shown | null} action - What a yes would let run
 * @returns {string[]} Its lines, if there are any
 */
const actionLines = action =>
  action?.text
    ? [
        `- ${action.label}: ${detailValue(action.text)}${action.more ? `, ${action.more}` : ''}`,
        ...(action.args ? [action.args] : []),
      ]
    : [];

/**
 * The lines for the details an approval has among those named.
 *
 * @param {Approval} approval - The approval
 * @param {string[]} keys - The details to list
 * @returns {string[]} One line per detail
 */
const detailLines = ({ detail }, keys) =>
  keys
    .filter(key => typeof detail[key] === 'string' && detail[key] !== '')
    .map(key => `- ${key}: ${detailValue(detail[key])}`);

/**
 * A summary with its first line in bold. Bold ends at a line break and around
 * code, where its marks would show, so other lines and one with code stay plain.
 *
 * @param {string} summary - The summary as chat shows it
 * @returns {string} The summary as Markdown
 */
const emphasized = summary =>
  summary.replace(/^[^`*\n]*[^`*\s](?=\n|$)/, '**$&**');

/** A job that asked, by its full id. */
const JOB_REQUESTER = /^j_[a-z0-9]{20,30}$/i;

/**
 * What an announcement says of an approval. A command or a tool call comes
 * first, where no platform cuts it and no markup in the text before it can end
 * its code span or hide it. The requester is named in words: masking takes
 * `token:<label>` for a secret and hides the rest of the message.
 *
 * @param {Approval} approval - The approval
 * @returns {string} The description as Markdown
 */
const description = approval => {
  const requester = JOB_REQUESTER.test(approval.requestedBy)
    ? `job ${short(approval.requestedBy)}`
    : senderById(approval.requestedBy, short);
  const job =
    approval.jobId && !requester.includes(short(approval.jobId))
      ? ` for job ${short(approval.jobId)}`
      : '';

  return [
    ...actionLines(shownAction(approval)),
    emphasized(chatSummary(approval.summary)),
    `Requested by ${requester}${job} (${approval.kind}).`,
    ...detailLines(approval, LISTED_DETAILS),
  ].join('\n');
};

/**
 * Whether chat may approve an approval: only when its announcement holds all
 * that a yes allows, as it is stored, in one message. What it does not, such as
 * the values of a tool call's arguments, the change of a file edit or the
 * prompt of a held job, is approved where it can be read. Denying is always
 * allowed.
 *
 * @param {Approval} approval - The approval
 * @returns {boolean} True when chat shows enough of it to approve
 */
export const approvableInChat = approval => {
  if (lacksChange(approval)) {
    return false;
  }

  const action = shownAction(approval);
  if (action && (action.hides || action.text.length > APPROVAL_DETAIL_SHOWN)) {
    return false;
  }

  if (!holdsAll(approval)) {
    return false;
  }

  const text = description(approval);

  return scrubText(text, Infinity) === text && fitsOneMessage(text);
};

/**
 * @param {Approval} approval - The approval
 * @returns {boolean} Whether a review loop offers one more round
 */
const offersAnother = ({ detail }) =>
  Array.isArray(detail.choices) && detail.choices.includes('another');

/**
 * How to answer an approval in chat. One that chat may not approve can only
 * be denied here, and the line says where to read and approve it.
 *
 * @param {Approval} approval - The approval
 * @param {ApprovalNoticeOptions} options - Instance time zone, whether private
 * messages and reactions answer it, and where to approve one that needs a passkey
 * @returns {string} The line
 */
const answerLine = (
  approval,
  { timezone, now, inDm, reactions, passkeyAt }
) => {
  const expires = `Expires at ${deadline(approval.expiresAt, now, timezone)}.`;
  const where = inDm ? '' : ' in the group';

  const whole = approvableInChat(approval);
  const another = offersAnother(approval);

  if (
    approval.kind === 'approval' &&
    approval.detail.type === 'decision_request' &&
    (whole || !another)
  ) {
    const yes = another
      ? `use \`yes ${approval.ref}\`${where} for one more round, or `
      : '';
    return todo(
      `${yes || 'use '}\`no ${approval.ref}\`${where} to cancel. All options are in Approvals. ${expires}`
    );
  }

  if (lacksChange(approval)) {
    return todo(
      `deny it with \`no ${approval.ref}\`${where}. ${LACKS_CHANGE}. ${expires}`
    );
  }

  if (passkeyAt) {
    return todo(
      `${whole ? 'deny' : 'chat shows only part of this. Deny'} it with \`no ${approval.ref}\`${where}. ${expires} To approve it, ${whole ? '' : 'read the whole of it and '}use your passkey ${passkeyAt}`
    );
  }
  if (!whole) {
    return todo(
      `chat shows only part of this: read the whole of it on the dashboard's Approvals page or with \`vespiary approvals show ${approval.ref}\`${promptPlace(approval)}, then approve it there or with \`vespiary approvals approve ${approval.ref}\`. Deny it with \`no ${approval.ref}\`${where}. ${expires}`
    );
  }
  const unanswered = `\`dismiss ${approval.ref}\` closes it unanswered.`;
  if (!inDm) {
    return todo(
      `answer \`yes ${approval.ref}\` or \`no ${approval.ref}\` in the group, or open Approvals. ${expires} ${unanswered}`
    );
  }

  const how = reactions
    ? `, quote this message with yes/no, or react ${THUMBS_UP}/${THUMBS_DOWN}`
    : ' or quote this message with yes/no';

  return todo(
    `answer \`yes ${approval.ref}\` or \`no ${approval.ref}\`${how}. ${expires} ${unanswered}`
  );
};

/**
 * Writes the announcement of a pending approval. How to answer one that chat
 * may not approve, or that needs a passkey, comes first: masking can hide all
 * that follows a word.
 *
 * @param {Approval} approval - The approval
 * @param {ApprovalNoticeOptions} options - What the line on how to answer needs
 * @returns {string} The announcement as Markdown
 */
const announcement = (approval, options) => {
  const parts = [description(approval), answerLine(approval, options)];

  return (
    approvableInChat(approval) && !options.passkeyAt
      ? parts
      : parts.toReversed()
  ).join('\n\n');
};

/** Formats the title separately so masking cannot consume the rest of the notice.
 * @param {string} summary - The original decision title
 * @returns {string} A safe title for chat
 */
export const decisionTitle = summary => {
  const title = plainText(
    summary.replaceAll(/[\s\p{Cc}\p{Z}]+/gu, ' ').replaceAll('`', 'ˋ'),
    ''
  ).trim();
  const shown = title ? detailValue(title) : 'Untitled decision';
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
  const sensitive = approvalAction(approval, { approve: true });
  let passkeyAt;

  if (sensitive) {
    passkeyAt = await dashboardPlace(services, sensitive);
  }

  const decision = isDecision(approval);
  const text = decision
    ? decisionNotice(approval, instance.publicUrl, event.data.reminder === true)
    : announcement(approval, {
        timezone: instance.timezone,
        now: clock.now(),
        ...hub.messagingSettings().approvals,
        passkeyAt,
      });

  const recipientIds = await approvers(services, approval);

  await enqueueInternal(
    services,
    {
      kind: 'approval',
      category: 'approvals',
      reminder: event.data.reminder === true,
      groupText: decision
        ? undefined
        : todo(
            `review approval \`${approval.ref}\` on the dashboard’s Approvals page before answering.`
          ),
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
    text: `Approval ${ref} was ${verdict} by ${data.by ? actorName(String(data.by)) : 'someone'}${via}.`,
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
