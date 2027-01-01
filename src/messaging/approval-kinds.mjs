/**
 * What an approval asks about, for the message that announces it and for the
 * setting that says which of them a private chat may approve.
 */

import { scrubText } from '#core/scrub.mjs';
import { summarize } from '#security/call-text.mjs';
import { ASK, REASONS } from '#security/patterns.mjs';
import {
  GATE_OWNER_KIND,
  ISSUE_WRITE_KIND,
  MCP_CONFIRM_KIND,
  SYSTEM_APPROVAL_KINDS,
} from '#services/constants.mjs';
import { isGateEdit } from '#web/lib/file-edits.mjs';

/** @import { PRIVATE_ANSWER_KINDS } from '#config/constants.mjs' */
/** @import { Approval } from '#services/types.d.ts' */
/** @import { MessagingSettings } from './types.d.ts' */

/** @typedef {typeof PRIVATE_ANSWER_KINDS[number]} AnswerKind */

/**
 * @param {Approval} approval - The approval
 * @returns {boolean} Whether it asks about one call of an MCP server's tool
 */
export const isToolCall = ({ kind, detail }) =>
  kind === 'mcp-server' && detail.tool !== undefined;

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
export const isGateWorded = ({ kind, summary, detail }) => {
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
 * A gate question is about its command or edit. In other words than the gate's,
 * as for a rule an owner added, or with a reason the server cannot confirm, it
 * is a request of whoever filed it too.
 *
 * @param {Approval} approval - The approval
 * @returns {AnswerKind[]} What it asks about
 */
export const answerKindsOf = approval => {
  const { kind } = approval;

  if (kind === 'gate' || kind === GATE_OWNER_KIND) {
    const asked = isGateEdit(approval) ? 'edits' : 'commands';

    return isGateWorded(approval) && !approval.detail.unconfirmedReason
      ? [asked]
      : [asked, 'requests'];
  }
  if (
    isToolCall(approval) ||
    kind === MCP_CONFIRM_KIND ||
    kind === ISSUE_WRITE_KIND
  ) {
    return ['tools'];
  }

  return [SYSTEM_APPROVAL_KINDS.includes(kind) ? 'other' : 'requests'];
};

/**
 * @param {Approval} approval - The approval
 * @param {readonly AnswerKind[] | undefined} kinds - The kinds a private chat
 * may approve, or undefined for all of them
 * @returns {boolean} Whether a private chat may approve this one, which takes
 * every kind it is. A no counts whatever this says.
 */
export const approvableInPrivate = (approval, kinds) =>
  !kinds || answerKindsOf(approval).every(kind => kinds.includes(kind));

/**
 * @param {Pick<MessagingSettings, 'channels'>} settings - The channels
 * @returns {boolean} Whether one of them has a group to answer in
 */
export const hasGroup = ({ channels }) =>
  channels.some(channel => channel.enabled && channel.group);

/**
 * @param {MessagingSettings} settings - Live settings
 * @param {string | undefined} chatKind - Where the answer is given: anything but
 * `group` is private
 * @returns {{ privateKinds?: readonly AnswerKind[], grouped?: boolean }} The
 * kinds that may be approved there, when that is not all of them, and whether
 * there is a group to send them to
 */
export const privateLimit = (settings, chatKind) =>
  chatKind === 'group'
    ? {}
    : {
        privateKinds: settings.approvals.inDmKinds,
        grouped: hasGroup(settings),
      };
