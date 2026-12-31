import { DM_CONTEXT_NAMESPACE } from '#messaging/constants.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { SEALED_MARKER } from './constants.mjs';
import { openRow } from './kv.mjs';
import { aadOf, sealColumn, sealField } from './private-text.mjs';
import { OWN_NAMES } from './web-chat-conversations.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { ServiceDeps } from './types.d.ts' */

/**
 * One kind of stored text of private chats. A kind with a `cursor` is read in
 * pages by that column, the others at once.
 *
 * @typedef {object} HistoryKind
 * @property {string} [cursor] - The column pages follow
 * @property {number | string} [start] - What comes before every value of it
 * @property {(deps: ServiceDeps, after: number | string | undefined,
 * limit: number) => Promise<Row[]>} rows - Reads and locks the next rows
 * @property {(deps: ServiceDeps, row: Row) => Promise<boolean>} seal - Seals
 * one, and says whether it did
 */

/**
 * A column that still holds its text: a plain write of an older release can
 * have left a sealed value beside it.
 *
 * @param {string} column - The column, whose parameter is the marker
 * @returns {string} The condition
 */
const plain = column =>
  `${column} <> '' AND (${column}_sealed IS NULL OR ${column} <> ?)`;

/**
 * @param {ServiceDeps} deps - The store
 * @param {string} sql - A query whose rows the transaction rewrites
 * @param {SqlValue[]} params - Its parameters
 * @returns {Promise<Row[]>} The rows, locked
 */
const locking = ({ store }, sql, params) =>
  store.all(`${sql}${forUpdate(store)}`, params);

/**
 * @param {ServiceDeps} deps - The master key and store
 * @param {{ table: string, column: string, row: Row, aad: string,
 * keys?: string[] }} change - Which column of which row, found by `keys`
 * @returns {Promise<boolean>} Whether it was sealed
 */
const sealRow = async (deps, { table, column, row, aad, keys = ['id'] }) => {
  const [value, sealed] = sealColumn(deps, row[column], aad);
  await deps.store.run(
    `UPDATE ${table} SET ${column} = ?, ${column}_sealed = ?
     WHERE ${keys.map(key => `${key} = ?`).join(' AND ')}`,
    [value, sealed, ...keys.map(key => row[key])]
  );

  return sealed !== null;
};

/**
 * The message of an upload names its file too.
 *
 * @param {ServiceDeps} deps - The master key and store
 * @param {Row} upload - The upload, with its plain name
 * @returns {Promise<void>}
 */
const sealPartName = async (deps, { id, message_id: messageId }) => {
  const [message] = await locking(
    deps,
    'SELECT parts FROM web_chat_messages WHERE id = ?',
    [messageId]
  );
  const parts = fromJson(message?.parts, []);
  const sealed = parts.map((/** @type {Record<string, any>} */ part) =>
    part.uploadId === id && part.name
      ? { ...part, ...sealField(deps, 'name', part.name, aadOf.upload(id)) }
      : part
  );
  if (message) {
    await deps.store.run(
      'UPDATE web_chat_messages SET parts = ? WHERE id = ?',
      [toJson(sealed), messageId]
    );
  }
};

/** @type {HistoryKind} */
const requests = {
  cursor: 'id',
  start: '',
  /** @type {HistoryKind['rows']} */
  rows: (deps, after, limit) =>
    locking(
      deps,
      `SELECT id, person_id, text FROM requests
       WHERE chat_kind = 'dm' AND ${plain('text')} AND id > ?
       ORDER BY id LIMIT ?`,
      [SEALED_MARKER, after ?? '', limit]
    ),
  /** @type {HistoryKind['seal']} */
  seal: (deps, row) =>
    sealRow(deps, {
      table: 'requests',
      column: 'text',
      row,
      aad: aadOf.request(row.id, row.person_id),
    }),
};

/** @type {HistoryKind} */
const replies = {
  cursor: 'id',
  start: '',
  /** @type {HistoryKind['rows']} */
  rows: (deps, after, limit) =>
    locking(
      deps,
      `SELECT id, request_id, text FROM replies
       WHERE ${plain('text')} AND id > ? AND EXISTS (
         SELECT 1 FROM requests r
         WHERE r.id = replies.request_id AND r.chat_kind = 'dm')
       ORDER BY id LIMIT ?`,
      [SEALED_MARKER, after ?? '', limit]
    ),
  /** @type {HistoryKind['seal']} */
  seal: (deps, row) =>
    sealRow(deps, {
      table: 'replies',
      column: 'text',
      row,
      aad: aadOf.reply(row.id, row.request_id),
    }),
};

/**
 * What a person wrote, and the answers on their requests.
 *
 * @type {HistoryKind}
 */
const messages = {
  cursor: 'id',
  start: 0,
  /** @type {HistoryKind['rows']} */
  rows: (deps, after, limit) =>
    locking(
      deps,
      `SELECT id, person_id, text FROM web_chat_messages
       WHERE (direction = 'in' OR COALESCE(request_id, '') <> '')
         AND ${plain('text')} AND id > ?
       ORDER BY id LIMIT ?`,
      [SEALED_MARKER, after ?? 0, limit]
    ),
  /** @type {HistoryKind['seal']} */
  seal: (deps, row) =>
    sealRow(deps, {
      table: 'web_chat_messages',
      column: 'text',
      row,
      aad: aadOf.chat(row.person_id),
    }),
};

/**
 * Read at once: their key is the person and the id, and everyone can have a
 * `main`, so no page by id would be right.
 *
 * @type {HistoryKind}
 */
const conversationNames = {
  /** @type {HistoryKind['rows']} */
  rows: deps =>
    locking(
      deps,
      `SELECT person_id, id, title FROM web_chat_conversations
       WHERE ${plain('title')}
         AND title NOT IN (${[...OWN_NAMES].map(() => '?').join(', ')})
       ORDER BY person_id, id`,
      [SEALED_MARKER, ...OWN_NAMES]
    ),
  /** @type {HistoryKind['seal']} */
  seal: (deps, row) =>
    sealRow(deps, {
      table: 'web_chat_conversations',
      column: 'title',
      row,
      aad: aadOf.title(row.person_id, row.id),
      keys: ['person_id', 'id'],
    }),
};

/**
 * Uploads are locked before their messages, as when they are pruned.
 *
 * @type {HistoryKind}
 */
const uploads = {
  cursor: 'id',
  start: '',
  /** @type {HistoryKind['rows']} */
  rows: (deps, after, limit) =>
    locking(
      deps,
      `SELECT id, message_id, original FROM web_chat_uploads
       WHERE ${plain('original')} AND id > ? ORDER BY id LIMIT ?`,
      [SEALED_MARKER, after ?? '', limit]
    ),
  /** @type {HistoryKind['seal']} */
  seal: async (deps, row) => {
    const sealed = await sealRow(deps, {
      table: 'web_chat_uploads',
      column: 'original',
      row,
      aad: aadOf.upload(row.id),
    });
    if (row.message_id !== null) {
      await sealPartName(deps, row);
    }

    return sealed;
  },
};

/**
 * The last private message sent to each person on a chat channel. Its entry
 * keeps its age.
 *
 * @type {HistoryKind}
 */
const lastMessages = {
  cursor: 'key',
  start: '',
  /** @type {HistoryKind['rows']} */
  rows: (deps, after, limit) =>
    locking(
      deps,
      `SELECT namespace, key, value FROM kv
       WHERE namespace = ? AND key > ? ORDER BY key LIMIT ?`,
      [DM_CONTEXT_NAMESPACE, after ?? '', limit]
    ),
  /** @type {HistoryKind['seal']} */
  seal: async (deps, row) => {
    const entry = openRow(deps.secrets, row);
    if (!entry?.text) {
      return false;
    }
    const words = sealField(deps, 'text', entry.text, aadOf.dmLast(row.key));
    await deps.store.run(
      'UPDATE kv SET value = ? WHERE namespace = ? AND key = ?',
      [JSON.stringify({ ...entry, ...words }), row.namespace, row.key]
    );

    return 'sealed' in words;
  },
};

export const HISTORY_KINDS = [
  requests,
  replies,
  messages,
  conversationNames,
  uploads,
  lastMessages,
];
