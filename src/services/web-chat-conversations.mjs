import { ID_PREFIX } from '#core/constants.mjs';
import { notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

import { conversation } from './web-chat-history.mjs';

/** @import { ServiceDeps } from './types.d.ts' */

/**
 * Until a person names or adds a chat their original transcript needs no row.
 * @param {ServiceDeps} deps - Store
 * @param {string} personId - Signed-in person
 * @returns {Promise<{id:string,title:string}[]>} Their chats
 */
export const conversations = async ({ store }, personId) => {
  const rows = await store.all(
    'SELECT id,title FROM web_chat_conversations WHERE person_id=? ORDER BY id',
    [personId]
  );
  return rows.length
    ? rows.map(row => ({ id: String(row.id), title: String(row.title) }))
    : [{ id: 'main', title: 'Chat' }];
};

/**
 * Resolve an omitted id for existing clients without accepting a foreign id.
 * @param {{id:string}[]} chats - The person's chats
 * @param {string} [id] - Selected chat
 * @returns {string} Its id
 */
export const selectedChat = (chats, id) => {
  const selected = id ?? chats[0]?.id;
  if (!selected || !chats.some(chat => chat.id === selected)) {
    throw notFound('Conversation not found. Choose another chat.');
  }
  return selected;
};

/**
 * @typedef {{action:'create',title:string}|{action:'rename',conversationId:string,title:string}|{action:'clear'|'delete',conversationId:string}} ChatChange
 */

/**
 * Change only the caller's transcript. Keep routing metadata until retention
 * expires so a late reply cannot appear in another conversation.
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} personId - Signed-in person
 * @param {ChatChange} change - Requested edit
 * @returns {Promise<{id:string}>} Conversation to show afterwards
 */
export const changeConversation = (deps, personId, change) =>
  deps.tx.run(async () => {
    const { store } = deps;
    const chats = await conversations(deps, personId);
    if (chats.some(chat => chat.id === 'main')) {
      await store.run(
        "INSERT INTO web_chat_conversations (person_id,id,title) VALUES (?,'main','Chat') ON CONFLICT DO NOTHING",
        [personId]
      );
    }
    if (change.action === 'create') {
      const id = newId(ID_PREFIX.conversation);
      await store.run(
        'INSERT INTO web_chat_conversations (person_id,id,title) VALUES (?,?,?)',
        [personId, id, change.title]
      );
      return { id };
    }
    const id = selectedChat(chats, change.conversationId);
    if (change.action === 'rename') {
      await store.run(
        'UPDATE web_chat_conversations SET title=? WHERE person_id=? AND id=?',
        [change.title, personId, id]
      );
    } else {
      await store.run(
        `UPDATE web_chat_messages SET cleared=1,text='',parts='[]'
 WHERE person_id=? AND conversation_id=? AND cleared=0 AND ${conversation}`,
        [personId, id]
      );
      if (change.action === 'delete') {
        await store.run(
          'DELETE FROM web_chat_conversations WHERE person_id=? AND id=?',
          [personId, id]
        );
        const remaining = await conversations(deps, personId);
        return { id: selectedChat(remaining) };
      }
    }
    return { id };
  });
