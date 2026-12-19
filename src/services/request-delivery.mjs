/** @import { z } from 'zod' */
/** @import { postSchema } from './requests.mjs' */
/** @import { ServiceDeps } from './types.d.ts' */

/**
 * Platform ids are local to a conversation. A DM must also belong to the
 * same person, even if an adapter reuses a chat id.
 *
 * @param {ServiceDeps} deps - The store
 * @param {z.output<typeof postSchema>} data - The incoming request
 * @returns {Promise<string | null>} The request whose reply was quoted
 */
export const parentOf = async ({ store }, data) => {
  if (data.source !== 'chat' || !data.quotedMessageId) {
    return null;
  }

  const dm = data.chatKind === 'dm';
  const row = await store.get(
    `SELECT r.id FROM replies p JOIN requests r ON r.id = p.request_id
     WHERE p.platform_message_id = ? AND r.source = 'chat'
       AND r.channel_id = ? AND r.chat_kind = ? AND r.chat_id = ?
       ${dm ? 'AND r.person_id = ?' : ''}
     ORDER BY p.delivered_at DESC LIMIT 1`,
    [
      data.quotedMessageId,
      data.channelId ?? null,
      data.chatKind ?? null,
      data.chatId ?? null,
      ...(dm ? [data.personId ?? null] : []),
    ]
  );

  return row?.id ?? null;
};

/**
 * Marks a reply delivered to its chat.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} replyId - The reply id
 * @param {string} [messageId] - Platform id for future quotes
 * @returns {Promise<void>}
 */
export const markDelivered = async ({ store, clock }, replyId, messageId) => {
  await store.run(
    'UPDATE replies SET delivered_at = ?, platform_message_id = ? WHERE id = ? AND delivered_at IS NULL',
    [clock.now(), messageId || null, replyId]
  );
};
