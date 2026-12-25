/** @import { HubDeps, Inbound, ReplyOptions } from './types.d.ts' */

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
