import { basename } from 'node:path';

import { ID_PREFIX } from '#core/constants.mjs';
import { sqlList } from '#store/sql.mjs';

import { DELETE_CHUNK, DELETED_UPLOADS_NAMESPACE } from './constants.mjs';

/** @import { ServiceDeps } from './types.d.ts' */

/** A file name that says whose the file is. */
const OWNED_NAME = new RegExp(`^(${ID_PREFIX.person}_[^.]+)\\.`);

/**
 * The name an upload is stored under. It says whose the file is, so the file
 * goes with its person also where the database has no upload for it: after the
 * restore of a backup from before the upload.
 *
 * @param {string} personId - Whose
 * @param {string} name - A name of its own
 * @returns {string} The name
 */
export const uploadName = (personId, name) => `${personId}.${name}`;

/**
 * Whose a file is, by its name.
 *
 * @param {string} name - The file's name
 * @returns {string | null} The person's id, or null in an older name
 */
const ownerIn = name => OWNED_NAME.exec(name)?.[1] ?? null;

/**
 * An upload's name for elsewhere, such as another node, an approval or the
 * audit log, where it would outlive the person.
 *
 * @param {string} name - The file's name
 * @returns {string} The name without whose it is
 */
export const withoutOwner = name => name.replace(OWNED_NAME, '');

/**
 * Records for good what is deleted, for the nodes that have the files.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string[]} keys - File names, or the id of a person whose files all go
 * @returns {Promise<void>}
 */
const record = async ({ store, clock }, keys) => {
  for (let start = 0; start < keys.length; start += DELETE_CHUNK) {
    const chunk = keys.slice(start, start + DELETE_CHUNK);

    await store.run(
      `INSERT INTO kv (namespace, key, value, updated_at)
       VALUES ${chunk.map(() => "(?, ?, 'true', ?)").join(', ')}
       ON CONFLICT (namespace, key) DO NOTHING`,
      chunk.flatMap(key => [DELETED_UPLOADS_NAMESPACE, key, clock.now()])
    );
  }
};

/**
 * Deletes uploads of the dashboard chat, inside the caller's transaction, and
 * records their file names. The file may be on another node, or on one that is
 * off: each node deletes the recorded files it has.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} where - The uploads' condition
 * @param {(string | number)[]} params - Its parameters
 * @returns {Promise<string[]>} Where their files were stored
 */
export const deleteUploads = async (deps, where, params) => {
  const rows = await deps.store.all(
    `DELETE FROM web_chat_uploads WHERE ${where} RETURNING path`,
    params
  );
  const paths = rows.map(row => String(row.path));

  await record(
    deps,
    paths.map(path => basename(path))
  );

  return paths;
};

/**
 * Deletes a removed person's uploads, inside the caller's transaction, with
 * the files that only their name says are theirs.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} personId - Whose
 * @returns {Promise<void>}
 */
export const deleteUploadsOf = async (deps, personId) => {
  await deleteUploads(deps, 'person_id = ?', [personId]);
  await record(deps, [personId]);
};

/**
 * Which of these files belonged to an upload that was deleted, or to a person
 * who was removed. One that has an upload again, put back by hand, did not.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string[]} names - File names
 * @returns {Promise<Set<string>>} The names of files to delete
 */
export const deletedUploads = async ({ store }, names) => {
  const keys = [
    ...new Set(names.flatMap(name => [name, ownerIn(name) ?? name])),
  ];
  /** @type {Set<string | null>} */
  const recorded = new Set();

  for (let start = 0; start < keys.length; start += DELETE_CHUNK) {
    const chunk = keys.slice(start, start + DELETE_CHUNK);
    const rows = await store.all(
      `SELECT key FROM kv WHERE namespace = ? AND key IN ${sqlList(chunk)}`,
      [DELETED_UPLOADS_NAMESPACE, ...chunk]
    );

    for (const row of rows) {
      recorded.add(String(row.key));
    }
  }

  if (recorded.size === 0) {
    return new Set();
  }

  const rows = await store.all('SELECT path FROM web_chat_uploads');
  const present = new Set(rows.map(row => basename(String(row.path))));

  return new Set(
    names.filter(
      name =>
        !present.has(name) &&
        (recorded.has(name) || recorded.has(ownerIn(name)))
    )
  );
};

/**
 * Whose a file of the dashboard chat is.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} path - The file
 * @returns {Promise<string | null>} The person's id, or null for another file
 */
export const uploaderOf = async ({ store }, path) => {
  const row = await store.get(
    'SELECT person_id FROM web_chat_uploads WHERE path = ?',
    [path]
  );

  return row ? String(row.person_id) : ownerIn(basename(path));
};
