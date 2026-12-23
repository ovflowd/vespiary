import { scrubText } from '#core/scrub.mjs';
import { collapseWhitespace, truncate } from '#core/text.mjs';

import { SUMMARY_QUOTED } from './constants.mjs';

/** @import { Approval, Person } from '#services/types.d.ts' */
/**
 * @import {
 *   ChannelRuntime,
 *   HubDeps,
 *   Inbound,
 *   PlatformMessage,
 *   PlatformReaction,
 *   ReplyOptions,
 * } from './types.d.ts'
 */

/**
 * Records how an inbound message was handled, for the dashboard's channel
 * history.
 *
 * @param {HubDeps} deps - Services
 * @param
 * {{ runtime: ChannelRuntime, message: PlatformMessage | PlatformReaction }}
 * inbound - Channel and message
 * @param {{ handledAs: string, person: Person | null }} outcome - What it was,
 * and who sent it
 * @returns {Promise<void>}
 */
export const recordInbound = async (
  { services },
  { runtime, message },
  { handledAs, person }
) => {
  await services.eventsLog.append('messaging.inbound', {
    subject: { kind: 'channel', id: runtime.id },
    data: {
      channelId: runtime.id,
      platform: runtime.config.platform,
      chatKind: message.chatKind,
      messageId: message.messageId,
      personId: person?.id ?? null,
      handledAs,
    },
  });
};

/**
 * Answers in the chat the message came from.
 *
 * @param {HubDeps} deps - The hub
 * @param {Inbound} inbound - Channel and message answered
 * @param {string} text - The answer
 * @param {ReplyOptions} [options] - Kind and header of the answer
 * @returns {Promise<boolean>} True when it was sent
 */
export const replyTo = (
  { hub },
  { runtime, message, person },
  text,
  options = {}
) => hub.reply(runtime, message, text, { ...options, person });

/**
 * Acknowledges a message with a reaction; text only when the platform cannot
 * react.
 *
 * @param {HubDeps} deps - The hub
 * @param {Inbound} inbound - Channel and message acknowledged
 * @param {string} emoji - The reaction
 * @param {string | {text:string, options:ReplyOptions}} fallback - Reply sent if reacting fails
 * @returns {Promise<void>}
 */
export const acknowledge = async (deps, inbound, emoji, fallback) => {
  const reacted = await deps.hub.react(inbound.runtime, inbound.message, emoji);

  if (!reacted) {
    const reply =
      typeof fallback === 'string'
        ? { text: fallback, options: undefined }
        : fallback;
    await replyTo(deps, inbound, reply.text, reply.options);
  }
};

/**
 * The sentence that tells the channel who decided an approval.
 *
 * @param {Person} person - Who decided
 * @param {Approval} approval - The approval
 * @param {boolean} approve - Their answer
 * @returns {string} "Alice approved ref `K7Q2`." plus the summary quoted
 */
export const verdictText = (person, approval, approve) => {
  const verdict = approve ? 'approved' : 'denied';
  const summary = collapseWhitespace(approval.summary).slice(0, SUMMARY_QUOTED);

  return `${person.name} ${verdict} ref \`${approval.ref}\`.\n> ${summary}`;
};

/**
 * Explains that an approval cannot be answered any more.
 *
 * @param {Approval} approval - The approval
 * @returns {string} The explanation
 */
export const notOpen = approval => {
  const state = approval.state === 'pending' ? 'expired' : approval.state;

  return `Ref \`${approval.ref}\` is not open any more (${state}).`;
};

/** What became of a message that starts like an answer and is none. */
const NOT_PASSED_ON =
  'Your message was not passed on; a question reaches the orchestrator when it does not start with yes or no.';

/**
 * Where an approval can be read whole: its message may have cut it.
 *
 * @param {string} ref - The approval's ref
 * @returns {string} The start of a sentence
 */
const readWhole = ref =>
  `Read all of it on the dashboard's Approvals page or with \`vespiary approvals show ${ref}\``;

/**
 * Explains that a message which starts like an answer decided nothing, and how
 * to answer. With several approvals it names none, so nobody copies an answer
 * to the wrong one, and it offers no yes to what chat shows only in part.
 *
 * @param {Approval[]} about - The open approvals it named or quoted
 * @param {boolean} approvable - Whether chat may approve the first
 * @returns {string} The explanation
 */
export const notClear = (about, approvable) => {
  const [{ ref }] = /** @type {[Approval]} */ (about);

  if (about.length > 1) {
    return `Not decided: that is about more than one approval. Answer each in a message of its own: only \`yes\` or \`no\` as a reply to it, or with its ref. ${NOT_PASSED_ON}`;
  }

  return approvable
    ? `Not decided: to answer, send only \`yes ${ref}\` or \`no ${ref}\`. ${NOT_PASSED_ON}`
    : `Not decided: chat shows only part of \`${ref}\`. ${readWhole(ref)}, and approve it there. To deny it, send only \`no ${ref}\`. ${NOT_PASSED_ON}`;
};

/**
 * Explains that a message which goes on as ordinary text answered no approval.
 * It says what the approval is about and offers no answer to copy: the sender
 * may only have asked something.
 *
 * @param {Approval[]} about - The open approvals it named or quoted, none for a
 * yes or no to nothing
 * @returns {string} The explanation
 */
export const stillOpen = ([first, ...others]) => {
  if (!first) {
    return 'An approval still waits. Reply to its message to answer it.';
  }
  if (others.length > 0) {
    return 'That did not answer an approval. More than one still waits; their messages say how to answer.';
  }

  const summary = scrubText(collapseWhitespace(first.summary), Infinity);

  return `That did not answer an approval. \`${first.ref}\` still waits:\n> ${truncate(summary, SUMMARY_QUOTED)}\n${readWhole(first.ref)}; its message says how to answer.`;
};

/**
 * Records a chat action of a known person in the audit log.
 *
 * @param {HubDeps} deps - Services
 * @param {{ runtime: ChannelRuntime, person: Person }} who - Channel and person
 * @param
 * {{ action: string, target: string | null, data: Record<string, unknown> }}
 * entry - What happened
 * @returns {Promise<void>}
 */
export const auditChat = async ({ services }, { runtime, person }, entry) => {
  await services.audit.record({
    actor: `chat:${person.name}`,
    actorPersonId: person.id,
    via: runtime.config.platform,
    action: entry.action,
    target: entry.target,
    data: { channelId: runtime.id, ...entry.data },
  });
};
