/** @import { ChatMessage } from '../types.d.ts' */

/**
 * Only progress tied to a request belongs in the conversation.
 * @param {ChatMessage} message - Stored message
 * @returns {boolean} Whether the panel shows it
 */
export const inConversation = message =>
  (message.kind === 'text' &&
    (message.direction === 'in' ||
      Boolean(message.requestId) ||
      (!/^(?:warning|critical|info) · /i.test(message.text) &&
        !/^ℹ️ \*\*.*\*\*/s.test(message.text)))) ||
  (message.kind === 'progress' && Boolean(message.requestId));

/**
 * How many answers came after the last message read.
 *
 * @param {ChatMessage[]} messages - The thread
 * @param {number} readId - The last message read
 * @returns {number} The unread answers
 */
export const unreadOf = (messages, readId) =>
  messages.filter(
    message =>
      inConversation(message) &&
      message.direction === 'out' &&
      message.id > readId
  ).length;
