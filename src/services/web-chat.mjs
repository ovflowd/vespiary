import { ID_PREFIX } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { toJson } from '#store/columns.mjs';

import { postKind } from './notification-posts.mjs';
import {
  conversations,
  changeConversation,
  nameConversation,
  pruneConversations,
  selectedChat,
} from './web-chat-conversations.mjs';
import {
  chatContext,
  messageOf,
  list,
  readState,
  notices,
} from './web-chat-history.mjs';

/** @import {ChatDeps} from './web-chat-history.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   ServiceDeps,
 *   WebChatMessage,
 *   WebChatMessageInput,
 *   WebChatPart,
 *   WebChatUpload,
 *   WebChatUploadInput,
 * } from './types.d.ts'
 */
/** @import { BoundOperations } from './types.d.ts' */

/**
 * An upload row, with where it is stored.
 *
 * @param {Row} row - The row
 * @returns {WebChatUpload} The upload
 */
const uploadOf = row => ({
  id: row.id,
  personId: row.person_id,
  messageId: row.message_id === null ? null : Number(row.message_id),
  kind: row.kind,
  path: row.path,
  mime: row.mime,
  size: Number(row.size),
  original: row.original,
  createdAt: Number(row.created_at),
  attachedAt: row.attached_at === null ? null : Number(row.attached_at),
});

/**
 * Route immediate answers by inbound message and deferred ones by request.
 * What answers neither goes to the original chat, or the oldest one left.
 * @param {ServiceDeps} deps - Transcript
 * @param {WebChatMessageInput} input - Message to append
 * @returns {Promise<{id:string,cleared:boolean}>} Destination
 */
const destination = async (deps, input) => {
  const ref = input.sourceMessageId ?? input.requestId;
  if (input.direction === 'out' && ref) {
    const row = await deps.store.get(
      `SELECT conversation_id,cleared FROM web_chat_messages
 WHERE person_id=? AND direction='in' AND ${input.sourceMessageId ? 'id' : 'request_id'}=? ORDER BY id DESC LIMIT 1`,
      [input.personId, ref]
    );
    if (row) {
      return {
        id: String(row.conversation_id),
        cleared: Number(row.cleared) === 1,
      };
    }
  }
  if (input.conversationId) {
    return { id: input.conversationId, cleared: false };
  }
  const chats = await conversations(deps, input.personId);
  return { id: selectedChat(chats), cleared: false };
};

/**
 * Adds a message to a person's thread.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {WebChatMessageInput} original - What was said, by whom
 * @returns {Promise<WebChatMessage>} The stored message
 */
const append = async (deps, original) => {
  const { store, clock } = deps;
  const { id, cleared } = await destination(deps, original);
  const input = cleared
    ? { ...original, text: '', parts: [], notificationKeys: undefined }
    : original;
  const row = await store.get(
    `INSERT INTO web_chat_messages
       (person_id, direction, kind, text, parts, request_id, created_at, owner_only, approval_id, project_id, required_roles, required_projects, notification_kind, required_permission, conversation_id, cleared)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    [
      input.personId,
      input.direction,
      input.notificationKeys ? 'digest' : input.kind,
      input.notificationKeys || input.kind === 'approval' ? '' : input.text,
      toJson(input.notificationKeys ?? input.parts ?? []),
      input.requestId ?? null,
      clock.now(),
      input.ownerOnly ? 1 : 0,
      input.approvalId ?? null,
      input.projectId ?? null,
      input.requiredRoles ? toJson(input.requiredRoles) : null,
      toJson(input.requiredProjects ?? []),
      postKind(input),
      input.requiredPermission ?? null,
      id,
      cleared ? 1 : 0,
    ]
  );

  return messageOf(/** @type {Row} */ (row));
};

/**
 * Records that a person read up to a message; never moves back.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} personId - Whose thread
 * @param {number} messageId - The last message read
 * @param {string} [conversationId] - Selected chat
 * @returns {Promise<string>} The selected conversation
 */
const markRead = async (deps, personId, messageId, conversationId) => {
  const { store, clock } = deps;
  const chats = await conversations(deps, personId);
  const id = selectedChat(chats, conversationId);
  if (id !== 'main') {
    await store.run(
      'UPDATE web_chat_conversations SET read_id=? WHERE person_id=? AND id=? AND read_id<?',
      [messageId, personId, id, messageId]
    );
    return id;
  }
  await store.run(
    `INSERT INTO web_chat_reads (person_id, read_id, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (person_id) DO UPDATE SET
       read_id = CASE WHEN excluded.read_id > web_chat_reads.read_id
         THEN excluded.read_id ELSE web_chat_reads.read_id END,
       updated_at = excluded.updated_at`,
    [personId, messageId, clock.now()]
  );
  return id;
};

/**
 * Marks a person's message as taken by Vespiary.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} personId - Whose message
 * @param {number} messageId - The message
 * @returns {Promise<boolean>} Whether it was theirs and not marked yet
 */
const markReceived = async ({ store, clock }, personId, messageId) => {
  const result = await store.run(
    `UPDATE web_chat_messages SET received_at = ?
     WHERE id = ? AND person_id = ? AND received_at IS NULL`,
    [clock.now(), messageId, personId]
  );

  return result.changes > 0;
};

/**
 * Records which request a person's message became. The orchestrator may have
 * been given that request already.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} personId - Whose message
 * @param {number} messageId - The message
 * @param {string} requestId - The request
 * @returns {Promise<void>}
 */
const linkRequest = async ({ store }, personId, messageId, requestId) => {
  await store.run(
    `UPDATE web_chat_messages SET request_id = ?,
       received_at = (SELECT wake_at FROM requests WHERE id = ?)
     WHERE id = ? AND person_id = ? AND direction = 'in'`,
    [requestId, requestId, messageId, personId]
  );
};

/**
 * Records a stored upload, not attached to a message yet.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {WebChatUploadInput} input - The stored file
 * @returns {Promise<WebChatUpload>} The upload
 */
const addUpload = async ({ store, clock }, input) => {
  const now = clock.now();
  const row = await store.get(
    `INSERT INTO web_chat_uploads
       (id, person_id, kind, path, mime, size, original, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    [
      newId(ID_PREFIX.webUpload, now),
      input.personId,
      input.kind,
      input.path,
      input.mime,
      input.size,
      input.original,
      now,
    ]
  );

  return uploadOf(/** @type {Row} */ (row));
};

/**
 * One of a person's uploads.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} personId - Whose
 * @param {string} id - The upload
 * @returns {Promise<WebChatUpload | null>} The upload, or null when it is
 * not theirs or gone
 */
const upload = async ({ store }, personId, id) => {
  const row = await store.get(
    `SELECT * FROM web_chat_uploads WHERE id = ? AND person_id = ?
       AND (message_id IS NULL OR EXISTS (
         SELECT 1 FROM web_chat_messages m WHERE m.id = web_chat_uploads.message_id
         AND m.person_id = web_chat_uploads.person_id AND m.cleared = 0))`,
    [id, personId]
  );

  return row ? uploadOf(row) : null;
};

/**
 * How many uploads a person has that no message took yet.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} personId - Whose
 * @returns {Promise<number>} The count
 */
const pendingUploads = async ({ store }, personId) => {
  const row = await store.get(
    `SELECT COUNT(*) AS n FROM web_chat_uploads
     WHERE person_id = ? AND attached_at IS NULL`,
    [personId]
  );

  return Number(row?.n ?? 0);
};

/**
 * Deletes one of a person's uploads that no message took.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} personId - Whose
 * @param {string} id - The upload
 * @returns {Promise<string | null>} Where its file is, or null when it is
 * not theirs, gone or sent
 */
const removeUpload = async ({ store }, personId, id) => {
  const row = await store.get(
    `DELETE FROM web_chat_uploads
     WHERE id = ? AND person_id = ? AND attached_at IS NULL RETURNING path`,
    [id, personId]
  );

  return row ? String(row.path) : null;
};

/**
 * Takes a person's pending uploads for their message.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} personId - Whose
 * @param {string[]} ids - The uploads
 * @param {number} messageId - The message they go with
 * @returns {Promise<WebChatUpload[]>} The uploads, in the order given
 * @throws {VespiaryError} E_INVALID when one is not theirs, gone or sent
 * already
 */
const attach = async (deps, personId, ids, messageId) => {
  /** @type {WebChatUpload[]} */
  const taken = [];

  for (const id of ids) {
    const result = await deps.store.run(
      `UPDATE web_chat_uploads SET message_id = ?, attached_at = ?
       WHERE id = ? AND person_id = ? AND attached_at IS NULL`,
      [messageId, deps.clock.now(), id, personId]
    );

    if (result.changes === 0) {
      throw invalid(`upload ${id} is gone or was sent already`);
    }

    const found = await upload(deps, personId, id);

    taken.push(/** @type {WebChatUpload} */ (found));
  }

  return taken;
};

/**
 * Adds what a person wrote, with the files they uploaded for it.
 *
 * @param {ChatDeps} deps - The store, people, transactor and clock
 * @param {{ personId: string, text: string, conversationId?:string, uploadIds: string[] }} input
 * - Who, what, and which uploads
 * @returns {Promise<{ message: WebChatMessage, uploads: WebChatUpload[] }>}
 * The message and its files
 */
const post = (deps, { personId, text, uploadIds, conversationId }) =>
  deps.tx.run(async () => {
    await deps.people.get(personId, { lock: true, idOnly: true });
    const chats = await conversations(deps, personId);
    const id = selectedChat(chats, conversationId);
    await nameConversation(deps, personId, id, text);
    const message = await append(deps, {
      conversationId: id,
      personId,
      direction: 'in',
      kind: 'text',
      text,
    });
    const uploads = await attach(deps, personId, uploadIds, message.id);
    /** @type {WebChatPart[]} */
    const parts = uploads.map(file => ({
      type: file.kind,
      uploadId: file.id,
      name: file.original,
      mime: file.mime,
      size: file.size,
    }));

    if (parts.length > 0) {
      await deps.store.run(
        'UPDATE web_chat_messages SET parts = ? WHERE id = ?',
        [toJson(parts), message.id]
      );
    }

    return { message: { ...message, parts }, uploads };
  });

/**
 * Deletes rows and returns the paths of the upload rows deleted with them.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} where - The uploads' condition
 * @param {(string | number)[]} params - Its parameters
 * @returns {Promise<string[]>} The paths
 */
const deleteUploads = async ({ store }, where, params) => {
  const rows = await store.all(
    `DELETE FROM web_chat_uploads WHERE ${where} RETURNING path`,
    params
  );

  return rows.map(row => String(row.path));
};

/** A person's message with an answer that is owed or on its way. */
const awaited = `direction = 'in' AND EXISTS (
  SELECT 1 FROM requests r WHERE r.id = web_chat_messages.request_id
    AND (r.status = 'open' OR EXISTS (
      SELECT 1 FROM replies p WHERE p.request_id = r.id AND p.delivered_at IS NULL)))`;

/**
 * Forgets what is old: uploads nobody sent within `pendingBefore`, and
 * messages, with their uploads, from before `before`.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {{ before: number, pendingBefore: number }} cutoffs - The times
 * @returns {Promise<string[]>} The paths of the files to delete
 */
const prune = (deps, { before, pendingBefore }) =>
  deps.tx.run(async () => {
    const pending = await deleteUploads(
      deps,
      'attached_at IS NULL AND created_at < ?',
      [pendingBefore]
    );
    const old = await deleteUploads(
      deps,
      'attached_at IS NOT NULL AND created_at < ?',
      [before]
    );

    // A message whose answer may still come keeps saying where it goes, without
    // its text: 2 is past the retention, 1 is what the person cleared.
    await deps.store.run(
      `UPDATE web_chat_messages SET cleared = 2, text = '', parts = '[]'
       WHERE created_at < ? AND cleared = 0 AND ${awaited}`,
      [before]
    );
    await deps.store.run(
      `DELETE FROM web_chat_messages WHERE created_at < ? AND NOT (${awaited})`,
      [before]
    );
    await pruneConversations(deps, before);

    return [...pending, ...old];
  });

/**
 * The paths of every upload still known, so files left by a removed person
 * can be found.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Set<string>>} The paths
 */
const uploadPaths = async ({ store }) => {
  const rows = await store.all('SELECT path FROM web_chat_uploads');

  return new Set(rows.map(row => String(row.path)));
};

/**
 * The dashboard chat's transcript: private conversations, the files they
 * upload, and how far they read. Requests and replies stay where they are;
 * this only keeps what the panel shows.
 *
 * @param {ChatDeps} deps - The store, transactor and clock
 * @returns {BoundOperations<{ chatContext:typeof chatContext, conversations: typeof conversations, changeConversation: typeof changeConversation, append: typeof append, list: typeof list,
 * readState: typeof readState, notices: typeof notices, markRead: typeof
 * markRead, markReceived: typeof markReceived, linkRequest: typeof linkRequest,
 * addUpload: typeof addUpload, upload: typeof upload, pendingUploads: typeof
 * pendingUploads, removeUpload: typeof removeUpload, post: typeof post, prune:
 * typeof prune, uploadPaths: typeof uploadPaths }>} The transcript operations.
 */
export const createWebChatService = deps =>
  bindOperations(deps, {
    chatContext,
    conversations,
    changeConversation,
    append,
    list,
    readState,
    notices,
    markRead,
    markReceived,
    linkRequest,
    addUpload,
    upload,
    pendingUploads,
    removeUpload,
    post,
    prune,
    uploadPaths,
  });
