import { collapseWhitespace } from '#core/text.mjs';
import { SOURCE_WRITE_KIND } from '#services/constants.mjs';

import { SUMMARY_CHARS, SUMMARY_QUOTED } from './constants.mjs';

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
 * Whether chat may approve an approval: not a write back whose change list a
 * chat announcement cuts, since nobody may approve a delete they were not
 * shown. Denying is always allowed.
 *
 * @param {Approval} approval - The approval
 * @returns {boolean} True when chat shows enough of it to approve
 */
export const approvableInChat = approval =>
  approval.kind !== SOURCE_WRITE_KIND ||
  approval.summary.length <= SUMMARY_CHARS;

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
