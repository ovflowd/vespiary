/**
 * The chat message of a pending approval, and what chat may approve: a title,
 * a brief line and a link.
 */
import { approvalAction, dashboardPlace } from '#access/sensitive.mjs';
import { forbidden, hasErrorCode } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { summarize } from '#security/call-text.mjs';
import { ASK, REASONS } from '#security/patterns.mjs';
import { LACKS_CHANGE, lacksChange } from '#services/approval-input.mjs';
import {
  GATE_OWNER_KIND,
  ISSUE_WRITE_KIND,
  MCP_CONFIRM_KIND,
  RUNNER_JOB_KIND,
  SOURCE_WRITE_KIND,
} from '#services/constants.mjs';
import { isDecision } from '#services/decision-input.mjs';
import { actorOf, senderById } from '#web/lib/actors.mjs';
import { approvalRisk, RISK_LABELS } from '#web/lib/approval-risk.mjs';
import {
  kindLabel,
  summaryVoice,
  vespiaryWorded,
} from '#web/lib/approvals.mjs';
import { isGateEdit } from '#web/lib/file-edits.mjs';

import { codeExcerpt } from './approval-text.mjs';
import {
  APPROVAL_BRIEF_CHARS,
  APPROVAL_KIND_CHARS,
  THUMBS_DOWN,
  THUMBS_UP,
} from './constants.mjs';
import { shortId } from './format.mjs';
import { deadline, todo } from './style.mjs';

/** @import { ApprovalNoticeOptions } from './options.d.ts' */
/** @import { Approval, Services } from '#services/types.d.ts' */

/**
 * @param {Approval} approval - The approval
 * @returns {boolean} Whether it asks about one call of an MCP server's tool
 */
const isToolCall = ({ kind, detail }) =>
  kind === 'mcp-server' && detail.tool !== undefined;

/**
 * @param {Approval} approval - The approval
 * @returns {boolean} Whether a review loop asks what to do next
 */
const isReviewChoice = ({ kind, detail }) =>
  kind === 'approval' && detail.type === 'decision_request';

/**
 * @param {Approval} approval - A review loop's question
 * @returns {boolean} Whether it offers one more round
 */
const offersAnother = ({ detail }) =>
  Array.isArray(detail.choices) && detail.choices.includes('another');

/**
 * Why chat may not approve an approval. How much of it a message shows is no
 * reason. Rejecting it in chat stays possible, but for a decision.
 *
 * @param {Approval} approval - The approval
 * @returns {'change' | 'decision' | 'passkey' | 'lasting' | 'choice'
 * | null} The reason, or null when a yes or a thumbs up approves it
 */
export const chatBar = approval => {
  if (lacksChange(approval)) {
    return 'change';
  }
  if (isDecision(approval)) {
    return 'decision';
  }
  if (approvalAction(approval, { approve: true })) {
    return 'passkey';
  }
  if (isToolCall(approval) && approval.detail.policy === 'once') {
    return 'lasting';
  }

  return isReviewChoice(approval) && !offersAnother(approval) ? 'choice' : null;
};

/**
 * @param {any} record - What was written and sent for an approval, if anything
 * @param {string} channel - Where it is answered
 * @returns {string | null} The message sent there, else the line naming it
 */
export const shownOn = (record, channel) =>
  record?.sent[channel] ?? record?.line ?? null;

/**
 * Refuses a yes from chat to what it may not approve (`chatBar`), and to an
 * approval no message was written for, such as one an older Vespiary
 * announced. An edit without its change is refused by the decision itself,
 * everywhere.
 *
 * @param {Services} services - Settings
 * @param {Approval} approval - The approval
 * @param {{ approve: boolean, record: unknown }} answer - Their answer, and what
 * the approval's chat message said, if one was written
 * @returns {Promise<void>}
 */
export const assertChatApproves = async (services, approval, answer) => {
  const { approve, record } = answer;
  const bar = chatBar(approval);

  if (!approve || bar === 'change' || (!bar && record)) {
    return;
  }

  const place = await dashboardPlace(services, {
    line: 'approvals',
    page: `/approvals/${encodeURIComponent(approval.ref)}`,
    where: 'Approvals',
  });

  throw forbidden(
    `${approval.ref} can’t be approved from chat. Approve it ${place}`
  );
};

/**
 * Masking takes all that follows some words, so a value that would take the
 * rest of the message with it is left out.
 *
 * @param {string} value - A quoted value
 * @returns {string} The value, or that it was withheld
 */
const standingAlone = value => {
  const followed = `${value}\nx`;

  return scrubText(followed, Infinity) === followed ? value : '(withheld)';
};

/**
 * @param {string} text - Text somebody else chose
 * @param {number} [limit] - How much of it to keep
 * @returns {string} It in a code span
 */
const quoted = (text, limit = APPROVAL_BRIEF_CHARS) =>
  standingAlone(codeExcerpt(text, limit));

/**
 * @param {Approval} approval - The approval
 * @param {boolean} [named] - Whether to quote a kind of a requester's own
 * @returns {string} Its kind in Vespiary's words
 */
const kindTitle = (approval, named = true) => {
  const { kind } = approval;

  if (kind === 'gate' || kind === GATE_OWNER_KIND) {
    return isGateEdit(approval)
      ? '**Change a protected file**'
      : '**Run a command**';
  }
  if (kind === 'request') {
    return '**Answer a request**';
  }

  const label = kindLabel(kind);

  if (label !== kind) {
    return `**${label}**`;
  }

  return named
    ? `**Request of kind** ${quoted(kind, APPROVAL_KIND_CHARS)}`
    : '**Request**';
};

/**
 * @param {Approval} approval - The approval
 * @returns {string} The title line of a notice that others may read: the kind
 * of action, and nothing somebody else chose
 */
export const publicTitle = approval => kindTitle(approval, false);

/**
 * @param {Services} services - Job lookups
 * @param {Approval} approval - The approval
 * @returns {Promise<string | null>} The branch of its job, when known
 */
const branchOf = async ({ jobs }, { jobId }) => {
  if (!jobId) {
    return null;
  }

  try {
    const job = await jobs.get(jobId);

    return job.branch ?? null;
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }

    throw error;
  }
};

/**
 * @param {Services} services - Project and job lookups
 * @param {Approval} approval - The approval
 * @returns {Promise<string>} The title line, from what Vespiary knows
 */
const titleLine = async (services, approval) => {
  const project = await services.approvals.projectOf(approval);
  const branch = await branchOf(services, approval);
  const where = project ? ` in ${quoted(project.name)}` : '';
  const on = branch ? `, branch ${quoted(branch)}` : '';

  return `${kindTitle(approval)}${where}${on}`;
};

/** A requester Vespiary words itself, or a name of one word. */
const PLAIN_REQUESTER = /^(?:(?:job|the|a) )?[\w-]+$/;

/**
 * A token is a program, whatever its name, and so is who puts a name of its own
 * before one.
 *
 * @param {string} requester - Who asked
 * @returns {string | null} The program's name, or null when no program asked
 */
const programName = requester => {
  const { name, role } = actorOf(requester);

  if (role === 'token' && name !== 'a token') {
    return name;
  }

  return / via token:(?!oauth:)/.test(requester)
    ? requester.replace(' via token:', ' via ')
    : null;
};

/**
 * The requester is named in words: masking takes `token:<label>` for a secret.
 *
 * @param {Approval} approval - The approval
 * @returns {string} Who asked, and for which job
 */
const askedLine = ({ requestedBy, jobId }) => {
  if (jobId && requestedBy === jobId) {
    return `Asked by job ${shortId(jobId)}.`;
  }

  const requester = senderById(requestedBy, shortId);
  const program = programName(requestedBy);
  const plain = PLAIN_REQUESTER.test(requester)
    ? standingAlone(requester)
    : quoted(requester);
  const name = program ? `the program ${quoted(program)}` : plain;
  const job =
    jobId && !requester.includes(shortId(jobId))
      ? ` for job ${shortId(jobId)}`
      : '';

  return `Asked by ${name}${job}.`;
};

/**
 * @param {Approval} approval - The approval
 * @returns {string} The first line of its summary, saying when more follows.
 * Ids in Vespiary's own wording are shortened.
 */
const summaryLine = ({ kind, summary }) => {
  // Masked whole first: a secret can span lines.
  const [first = '', ...rest] = scrubText(summary, Infinity)
    .trim()
    .split(/[\n\r\u2028\u2029]/u);
  const line = vespiaryWorded(kind)
    ? first.replaceAll(/\b[jp]_[\da-z]{22}\b/gi, shortId)
    : first;
  const more = rest.some(next => next.trim())
    ? ' … (more on the dashboard)'
    : '';

  return `${quoted(line)}${more}`;
};

/** Every reason the gate gives in words of its own. */
const GATE_REASONS = new Set([
  ...Object.values(REASONS),
  ...ASK.map(([, why]) => why),
]);

/**
 * Any agent can file a gate question, with a summary and a command of its
 * choice. The command stands for both only under the gate's own summary of it.
 *
 * @param {Approval} approval - The approval
 * @returns {boolean} Whether the summary says nothing the command does not
 */
const isGateWorded = ({ kind, summary, detail }) => {
  const { command, why } = detail;

  return (
    (kind === 'gate' || kind === GATE_OWNER_KIND) &&
    typeof command === 'string' &&
    String(why)
      .split('; ')
      .every(reason => GATE_REASONS.has(reason)) &&
    summary === scrubText(`${why}: ${summarize(command)}`, Infinity)
  );
};

/**
 * @param {Approval} approval - The approval
 * @returns {string} What says most about it, and what that is
 */
const briefLine = approval => {
  const { kind, detail } = approval;

  if (isGateWorded(approval)) {
    const label = isGateEdit(approval) ? 'File' : 'Command';

    return `${label}: ${quoted(String(detail.command))}`;
  }
  if (isToolCall(approval)) {
    return `Tool: ${quoted(`${detail.server}.${detail.tool}`)}`;
  }

  return `${summaryVoice(kind)}: ${summaryLine(approval)}`;
};

/**
 * @param {Approval} approval - The approval
 * @returns {string[]} What a yes covers that the message has none of
 */
const absentNotes = approval => {
  const { kind, detail } = approval;

  if (isGateEdit(approval)) {
    return ['The change is not shown here.'];
  }
  if (kind === RUNNER_JOB_KIND) {
    return ["The job's prompt is not shown here."];
  }
  if (kind === SOURCE_WRITE_KIND) {
    return ['The files and their contents are not shown here.'];
  }
  // A confirmation says when its summary names all that a yes does.
  if (kind === MCP_CONFIRM_KIND || kind === ISSUE_WRITE_KIND) {
    return detail.whole === true
      ? []
      : ['The summary leaves out part of what a yes does.'];
  }
  if (!isToolCall(approval)) {
    return [];
  }

  return [
    ...(Object.keys(Object(detail.arguments)).length > 0
      ? ['Its arguments are not shown here.']
      : []),
    ...(detail.policy === 'once'
      ? ['A yes would also allow every later call of this tool in this job.']
      : []),
  ];
};

/**
 * A review loop's risk is in accepting its findings, which chat cannot do.
 *
 * @param {Approval} approval - The approval
 * @returns {string[]} What a yes risks, in Vespiary's words
 */
const riskLines = approval => {
  const risk = isReviewChoice(approval) ? null : approvalRisk(approval);

  return risk ? [`**${RISK_LABELS[risk.category]}**: ${risk.why}`] : [];
};

/**
 * @param {Services} services - Settings
 * @param {Approval} approval - The approval
 * @returns {Promise<string>} Where the whole of it is
 */
const detailsLine = async (services, { ref }) => {
  const place = await dashboardPlace(services, {
    line: 'approvals',
    page: `/approvals/${encodeURIComponent(ref)}`,
    where: 'Approvals',
  });

  return place.includes('://')
    ? `Details: ${place.slice(place.indexOf(': ') + 2)}`
    : `Full details ${place}, or with \`vespiary approvals show ${ref}\``;
};

/**
 * @param {Approval} approval - The approval
 * @param {ApprovalNoticeOptions} options - Whether private messages and
 * reactions answer it
 * @returns {string} What to do about it
 */
const howToAnswer = (approval, { inDm, reactions }) => {
  const yes = `\`yes ${approval.ref}\``;
  const no = `\`no ${approval.ref}\``;
  const where = inDm ? '' : ' in the group';
  const rejects = `${no}${where} rejects it.`;
  const bar = chatBar(approval);

  switch (bar) {
    case 'change':
      return `deny it with ${no}${where}. ${LACKS_CHANGE}.`;
    case 'passkey':
      return `approve it on the dashboard with your passkey. ${rejects}`;
    case 'lasting':
      return `approve it on the dashboard. ${rejects}`;
    case 'choice':
      return `${no}${where} cancels the loop. The choices are on the dashboard.`;
  }

  const another = isReviewChoice(approval);
  const others = another ? ' Other choices are on the dashboard.' : '';

  if (!inDm) {
    return `answer ${yes} or ${no} in the group.${others}`;
  }
  if (!reactions) {
    return `answer ${yes} or ${no}, or reply yes or no to this message.${others}`;
  }

  return another
    ? `${THUMBS_UP} runs one more round, ${THUMBS_DOWN} cancels the loop.${others}`
    : `${THUMBS_UP} approve, ${THUMBS_DOWN} reject.`;
};

/**
 * Writes the announcement of a pending approval: a title, a brief line and a
 * link. Text somebody else wrote is only ever in a code span.
 *
 * @param {Services} services - Lookups and settings
 * @param {Approval} approval - The approval
 * @param {ApprovalNoticeOptions} options - What the line on how to answer needs
 * @returns {Promise<string | null>} The announcement as Markdown, or null when
 * masking would not let all of it through
 */
export const announcement = async (services, approval, options) => {
  const title = await titleLine(services, approval);
  const details = await detailsLine(services, approval);
  const { expiresAt } = approval;
  const expires = `Expires at ${deadline(expiresAt, options.now, options.timezone)}.`;
  const text = [
    title,
    askedLine(approval),
    briefLine(approval),
    ...riskLines(approval),
    ...absentNotes(approval),
    details,
    todo(`${howToAnswer(approval, options)} ${expires}`),
  ].join('\n');

  return scrubText(text, Infinity) === text ? text : null;
};
