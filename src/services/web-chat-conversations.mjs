import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { collapseWhitespace, truncate } from '#core/text.mjs';

import { CONVERSATION_NAME_CHARS, MAX_CONVERSATIONS } from './constants.mjs';
import { aadOf, readColumn, sealWhen } from './private-text.mjs';
import { conversation } from './web-chat-history.mjs';

/** @import { ChatDeps } from './web-chat-history.mjs' */
/** @import { ServiceDeps } from './types.d.ts' */

/** What a conversation is called until its first message names it. */
const UNNAMED = 'New chat';

/** Vespiary's own names, which SQL compares, so they stay readable. */
export const OWN_NAMES = new Set(['Chat', UNNAMED]);

/**
 * @param {ServiceDeps} deps - Master key and store
 * @param {string} personId - Whose conversation
 * @param {string} id - The conversation
 * @param {string} title - Its name
 * @returns {[string, string | null]} The `title` and `title_sealed` columns
 */
const titleColumns = (deps, personId, id, title) =>
  sealWhen(deps, !OWN_NAMES.has(title), title, aadOf.title(personId, id));

/**
 * A person's conversations, the newest first and the original last. Until
 * they name or add one, their original transcript needs no row.
 * @param {ServiceDeps} deps - Store
 * @param {string} personId - Signed-in person
 * @returns {Promise<{id:string,title:string}[]>} Their chats
 */
export const conversations = async ({ store, secrets }, personId) => {
  const rows = await store.all(
    'SELECT id,title,title_sealed FROM web_chat_conversations WHERE person_id=? ORDER BY id DESC',
    [personId]
  );
  return rows.length
    ? rows.map(row => ({
        id: String(row.id),
        title: readColumn(
          secrets,
          String(row.title),
          row.title_sealed,
          aadOf.title(personId, row.id)
        ),
      }))
    : [{ id: 'main', title: 'Chat' }];
};

/**
 * Resolve an omitted id to the oldest chat, which stays the same while others
 * come and go, without accepting a foreign id.
 * @param {{id:string}[]} chats - The person's chats
 * @param {string} [id] - Selected chat
 * @returns {string} Its id
 */
export const selectedChat = (chats, id) => {
  const selected = id ?? chats.at(-1)?.id;
  if (!selected || !chats.some(chat => chat.id === selected)) {
    throw notFound('Conversation not found. Choose another chat.');
  }
  return selected;
};

/**
 * @typedef {{action:'create',title?:string}|{action:'rename',conversationId:string,title:string}|{action:'clear'|'delete',conversationId:string}} ChatChange
 */

/**
 * Adds a conversation. One without a name takes the place of an unused one, so
 * pressing New chat twice does not leave an empty one behind.
 * @param {ServiceDeps} deps - Store and clock
 * @param {string} personId - Signed-in person
 * @param {number} count - How many they have
 * @param {string} [title] - Its name
 * @returns {Promise<{id:string}>} The conversation
 */
const createConversation = async (deps, personId, count, title) => {
  const { store, clock } = deps;
  if (title === undefined) {
    const unused = await store.get(
      `SELECT id FROM web_chat_conversations c WHERE person_id=? AND title IN ('Chat', ?)
 AND NOT EXISTS (SELECT 1 FROM web_chat_messages m
 WHERE m.person_id=c.person_id AND m.conversation_id=c.id AND m.cleared=0)
 ORDER BY id DESC LIMIT 1`,
      [personId, UNNAMED]
    );
    if (unused) {
      return { id: String(unused.id) };
    }
  }
  if (count >= MAX_CONVERSATIONS) {
    throw conflict(
      `You have ${MAX_CONVERSATIONS} conversations. Delete one to start another.`
    );
  }
  const id = newId(ID_PREFIX.conversation, clock.now());
  await store.run(
    'INSERT INTO web_chat_conversations (person_id,id,title,title_sealed) VALUES (?,?,?,?)',
    [personId, id, ...titleColumns(deps, personId, id, title ?? UNNAMED)]
  );
  return { id };
};

/**
 * Names a new conversation after its first message.
 * @param {ServiceDeps} deps - Store
 * @param {string} personId - Signed-in person
 * @param {string} id - The conversation
 * @param {string} text - What they wrote
 * @returns {Promise<void>}
 */
export const nameConversation = async (deps, personId, id, text) => {
  const title = truncate(collapseWhitespace(text), CONVERSATION_NAME_CHARS);
  if (title) {
    await deps.store.run(
      'UPDATE web_chat_conversations SET title=?, title_sealed=? WHERE person_id=? AND id=? AND title=?',
      [...titleColumns(deps, personId, id, title), personId, id, UNNAMED]
    );
  }
};

/**
 * Forgets conversations older than the retention whose messages are all gone.
 * @param {ServiceDeps} deps - Store
 * @param {number} before - Conversations started after this stay
 * @returns {Promise<void>}
 */
export const pruneConversations = async ({ store }, before) => {
  // The id starts with the time it was made.
  await store.run(
    `DELETE FROM web_chat_conversations WHERE id <> 'main' AND id < ?
 AND NOT EXISTS (SELECT 1 FROM web_chat_messages m
 WHERE m.person_id=web_chat_conversations.person_id
 AND m.conversation_id=web_chat_conversations.id)`,
    [newId(ID_PREFIX.conversation, before)]
  );
};

/**
 * Change only the caller's transcript. Keep routing metadata until retention
 * expires so a late reply cannot appear in another conversation.
 * @param {ChatDeps} deps - Store, people and clock
 * @param {string} personId - Signed-in person
 * @param {ChatChange} change - Requested edit
 * @returns {Promise<{id:string}>} Conversation to show afterwards
 */
export const changeConversation = (deps, personId, change) =>
  deps.tx.run(async () => {
    const { store, people } = deps;
    // An answer being delivered holds this lock, so it lands before or after.
    await people.get(personId, { lock: true, idOnly: true });
    const chats = await conversations(deps, personId);
    if (chats.some(chat => chat.id === 'main')) {
      await store.run(
        "INSERT INTO web_chat_conversations (person_id,id,title) VALUES (?,'main','Chat') ON CONFLICT DO NOTHING",
        [personId]
      );
    }
    if (change.action === 'create') {
      return createConversation(deps, personId, chats.length, change.title);
    }
    const id = selectedChat(chats, change.conversationId);
    if (change.action === 'rename') {
      await store.run(
        'UPDATE web_chat_conversations SET title=?, title_sealed=? WHERE person_id=? AND id=?',
        [...titleColumns(deps, personId, id, change.title), personId, id]
      );
    } else {
      await store.run(
        `UPDATE web_chat_messages SET cleared=1,text='',text_sealed=NULL,parts='[]'
 WHERE person_id=? AND conversation_id=? AND cleared<>1 AND ${conversation}`,
        [personId, id]
      );
      if (change.action === 'delete') {
        await store.run(
          'DELETE FROM web_chat_conversations WHERE person_id=? AND id=?',
          [personId, id]
        );
        const remaining = await conversations(deps, personId);
        return { id: String(remaining[0]?.id) };
      }
    }
    return { id };
  });
