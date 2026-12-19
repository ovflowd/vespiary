import { ID_PREFIX } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

import { digestLine } from './notifications.mjs';
import { effectivePermissions, listensTo } from './permissions.mjs';
import { sqlList, bindOperations, fromJson, toJson } from './utils.mjs';

/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   Person,
 *   ServiceDeps,
 *   Services,
 *   WebChatMessage,
 *   WebChatMessageInput,
 *   WebChatPart,
 *   WebChatUpload,
 *   WebChatUploadInput,
 * } from './types.d.ts'
 */

/** The most messages one read returns. */
const PAGE_LIMIT = 200;

/**
 * A message row as the API returns it.
 *
 * @param {Row} row - The row
 * @param {Map<string,string>} [lines] - Authorized digest lines by notification key
 * @returns {WebChatMessage} The message
 */
const messageOf = (row, lines) => {
  const digest = row.kind === 'digest';
  const parts = fromJson(row.parts, []);
  return {
    id: Number(row.id),
    direction: row.direction,
    kind: digest ? 'notice' : row.kind,
    text: digest
      ? /** @type {string[]} */ (parts)
          .map(key => lines?.get(key))
          .filter(Boolean)
          .join('\n')
      : row.text,
    parts: digest ? [] : parts,
    requestId: row.request_id ?? null,
    receivedAt: row.received_at === null ? null : Number(row.received_at),
    createdAt: Number(row.created_at),
  };
};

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
 * Adds a message to a person's thread.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {WebChatMessageInput} input - What was said, by whom
 * @returns {Promise<WebChatMessage>} The stored message
 */
const append = async ({ store, clock }, input) => {
  const row = await store.get(
    `INSERT INTO web_chat_messages
       (person_id, direction, kind, text, parts, request_id, created_at, owner_only, approval_id, project_id, required_roles)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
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
    ]
  );

  return messageOf(/** @type {Row} */ (row));
};

/**
 * @typedef {ServiceDeps & {
 * people: Services['people'],
 * inbox: (person: Person) => ReturnType<typeof import('./notifications.mjs').inboxOf>
 * }} ChatDeps
 */

// Old digests have no source keys. Exclude their unlinked outbound copies
// even on databases still receiving writes from a previous daemon.
const legacyDigest = `direction = 'out' AND request_id IS NULL AND kind IN ('text','notice')
  AND (text LIKE 'warning · % · %' OR text LIKE 'critical · % · %'
    OR text LIKE 'info · % · %' OR text LIKE 'success · % · %')`;

/** Match at least one authorized key before applying a limit or counting. */
const digestVisible = {
  sqlite:
    'EXISTS (SELECT 1 FROM json_each(parts) WHERE value IN (SELECT value FROM json_each(?)))',
  postgres:
    'EXISTS (SELECT 1 FROM jsonb_array_elements_text(parts) WHERE value IN (SELECT jsonb_array_elements_text(?::jsonb)))',
};

/**
 * Apply the same current rights before pagination and before counting.
 * @param {ChatDeps} deps - Services
 * @param {string} personId - Thread owner
 * @returns Visible rows and their current digest lines
 */
const visibility = async ({ people, store, inbox }, personId) => {
  const person = await people.get(personId, { idOnly: true });
  const { projects, actions } = effectivePermissions(person);
  const conditions = ['person_id = ?'];
  const params = [personId];
  if (
    !listensTo(person, { chatKind: 'dm', channelId: 'web' }) ||
    !actions.some(action => action === 'ask' || action === 'request')
  ) {
    conditions.push('1=0');
  }
  if (!person.roles.includes('owner')) {
    conditions.push('owner_only = 0');
  }
  const matches = person.roles.map(role => {
    params.push(`%"${role}"%`);
    return 'required_roles LIKE ?';
  });
  conditions.push(`(${['required_roles IS NULL', ...matches].join(' OR ')})`);
  if (!actions.includes('approve')) {
    conditions.push("kind <> 'approval'");
  }
  conditions.push(
    "(kind <> 'approval' OR EXISTS (SELECT 1 FROM approvals a WHERE a.id = web_chat_messages.approval_id))"
  );
  if (projects) {
    let allowed = '1=0';
    if (projects.length) {
      allowed = `project_id IN (SELECT id FROM projects WHERE id IN ${sqlList(projects)} OR name IN ${sqlList(projects)})`;
      params.push(...projects, ...projects);
    }
    conditions.push(
      `((project_id IS NULL AND kind <> 'approval') OR ${allowed})`
    );
  }
  conditions.push(`NOT (${legacyDigest})`);
  /** @type {Map<string,string>} */
  const lines = new Map();
  const digest = await store.get(
    "SELECT 1 FROM web_chat_messages WHERE person_id = ? AND kind = 'digest' LIMIT 1",
    [personId]
  );
  if (digest) {
    const { items } = await inbox(person);
    for (const row of items) {
      lines.set(row.key, digestLine(row));
    }
  }
  if (lines.size) {
    conditions.push(`(kind <> 'digest' OR ${digestVisible[store.driver]})`);
    params.push(toJson([...lines.keys()]));
  } else {
    conditions.push("kind <> 'digest'");
  }
  return { sql: conditions.join(' AND '), params, lines };
};

/**
 * A person's messages after `after`, oldest first; without `after`, the
 * newest page.
 *
 * @param {ChatDeps} deps - The store
 * @param {string} personId - Whose thread
 * @param {{ after?: number, before?:number, limit?: number }} [page] - Where to start, and
 * how many
 * @returns {Promise<WebChatMessage[]>} The messages
 */
const list = async (deps, personId, page = {}) => {
  const { store } = deps;
  const { sql, params, lines } = await visibility(deps, personId);
  const limit = Math.min(page.limit ?? PAGE_LIMIT, PAGE_LIMIT);

  if (page.after !== undefined) {
    const rows = await store.all(
      `SELECT * FROM web_chat_messages WHERE ${sql} AND id > ?
       ORDER BY id LIMIT ?`,
      [...params, page.after, limit]
    );

    return rows.map(row => messageOf(row, lines));
  }

  const rows = await store.all(
    `SELECT * FROM web_chat_messages WHERE ${sql}
     ${page.before === undefined ? '' : 'AND id < ?'} ORDER BY id DESC LIMIT ?`,
    page.before === undefined
      ? [...params, limit]
      : [...params, page.before, limit]
  );

  return rows.map(row => messageOf(row, lines)).toReversed();
};

/**
 * How far a person read, and how many answers came after that.
 *
 * @param {ChatDeps} deps - The store
 * @param {string} personId - Whose thread
 * @returns {Promise<{ readId: number, unread: number }>} The last message
 * read, and the answers since
 */
const readState = async (deps, personId) => {
  const { store } = deps;
  const { sql, params } = await visibility(deps, personId);
  const read = await store.get(
    'SELECT read_id FROM web_chat_reads WHERE person_id = ?',
    [personId]
  );
  const readId = read ? Number(read.read_id) : 0;
  const count = await store.get(
    `SELECT COUNT(*) AS n FROM web_chat_messages
     WHERE ${sql} AND direction = 'out' AND id > ?`,
    [...params, readId]
  );

  return { readId, unread: Number(count?.n ?? 0) };
};

/**
 * Records that a person read up to a message; never moves back.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} personId - Whose thread
 * @param {number} messageId - The last message read
 * @returns {Promise<void>}
 */
const markRead = async ({ store, clock }, personId, messageId) => {
  await store.run(
    `INSERT INTO web_chat_reads (person_id, read_id, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (person_id) DO UPDATE SET
       read_id = CASE WHEN excluded.read_id > web_chat_reads.read_id
         THEN excluded.read_id ELSE web_chat_reads.read_id END,
       updated_at = excluded.updated_at`,
    [personId, messageId, clock.now()]
  );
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
    'SELECT * FROM web_chat_uploads WHERE id = ? AND person_id = ?',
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
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {{ personId: string, text: string, uploadIds: string[] }} input
 * - Who, what, and which uploads
 * @returns {Promise<{ message: WebChatMessage, uploads: WebChatUpload[] }>}
 * The message and its files
 */
const post = (deps, { personId, text, uploadIds }) =>
  deps.tx.run(async () => {
    const message = await append(deps, {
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

    await deps.store.run('DELETE FROM web_chat_messages WHERE created_at < ?', [
      before,
    ]);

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
 * The dashboard chat's transcript: one thread per person, the files they
 * upload, and how far they read. Requests and replies stay where they are;
 * this only keeps what the panel shows.
 *
 * @param {ChatDeps} deps - The store, transactor and clock
 * @returns The web chat service
 */
export const createWebChatService = deps =>
  bindOperations(deps, {
    append,
    list,
    readState,
    markRead,
    markReceived,
    addUpload,
    upload,
    pendingUploads,
    removeUpload,
    post,
    prune,
    uploadPaths,
  });
