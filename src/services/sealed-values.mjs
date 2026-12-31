/**
 * Opens everything that the database holds encrypted, so that a move or a
 * restore finds out before it counts that the master key is the right one and
 * that the values came through.
 */
import { DM_CONTEXT_NAMESPACE } from '#messaging/constants.mjs';
import { fromJson } from '#store/columns.mjs';

import { FORWARDS, SEALED_MARKER } from './constants.mjs';
import { forwardAad } from './forwards.mjs';
import { openRow } from './kv.mjs';
import { openText } from './memory-content.mjs';
import { aadOf } from './private-text.mjs';
import { pushAad } from './push-devices.mjs';
import { decrypt } from './secrets.mjs';

/** @import { Secrets } from '#core/types.d.ts' */
/** @import { Row, Store } from '#store/types.d.ts' */
/** @import { ServiceDeps } from './types.d.ts' */

/**
 * A place with encrypted values: the rows that hold one, how a message names a
 * row, and what opens its values.
 *
 * @typedef {object} SealedPlace
 * @property {string} sql - Selects the rows
 * @property {(row: Row) => string} name - The table and the row, no secret
 * @property {(secrets: Secrets, row: Row) => unknown} open - Throws when a
 * value does not open
 */

/**
 * @param {string} sql - Selects the rows
 * @param {SealedPlace['name']} name - How a message names one
 * @param {SealedPlace['open']} open - Opens its values
 * @returns {SealedPlace} The place
 */
const place = (sql, name, open) => ({ sql, name, open });

/**
 * A column that holds sealed text where the plain one beside it has the marker.
 *
 * @param {{ table: string, column: string, plain: string, also?: string }} at
 * - The table, the sealed column, the plain one, and what the AAD needs
 * @param {(row: Row) => string} aad - What a row's value is bound to
 * @returns {SealedPlace} The place
 */
const beside = ({ table, column, plain, also = '' }, aad) =>
  place(
    `SELECT id, ${also} "${column}" AS sealed FROM ${table} WHERE "${column}" IS NOT NULL AND "${plain}" = '${SEALED_MARKER}'`,
    row => `${table} ${row.id}`,
    (secrets, row) => secrets.openString(row.sealed, aad(row))
  );

/** @type {SealedPlace[]} */
const PLACES = [
  place(
    'SELECT id, nonce, ciphertext, tag FROM secrets',
    row => `secrets ${row.id}`,
    (secrets, row) => decrypt(/** @type {ServiceDeps} */ ({ secrets }), row)
  ),
  place(
    'SELECT id, nonce, ciphertext, tag FROM memories',
    row => `memories ${row.id}`,
    (secrets, row) =>
      openText(/** @type {ServiceDeps} */ ({ secrets }), row, row.id)
  ),
  place(
    'SELECT id, memory_id, nonce, ciphertext, tag FROM memory_versions',
    row => `memory_versions ${row.id}`,
    (secrets, row) =>
      openText(/** @type {ServiceDeps} */ ({ secrets }), row, row.memory_id)
  ),
  place(
    'SELECT id, sealed FROM push_devices',
    row => `push_devices ${row.id}`,
    (secrets, row) => secrets.openString(row.sealed, pushAad(row.id))
  ),
  place(
    "SELECT namespace, key, value FROM kv WHERE value LIKE 'sealed:%'",
    row => `kv ${row.namespace}`,
    openRow
  ),
  place(
    `SELECT value FROM kv WHERE namespace = '${FORWARDS}'`,
    () => `kv ${FORWARDS}`,
    (secrets, row) => {
      const forward = fromJson(row.value, {});

      return secrets.openString(forward.privateKey, forwardAad(forward.id));
    }
  ),
  place(
    `SELECT key, value FROM kv WHERE namespace = '${DM_CONTEXT_NAMESPACE}'`,
    () => `kv ${DM_CONTEXT_NAMESPACE}`,
    (secrets, row) => {
      const { sealed } = fromJson(row.value, {});

      return sealed && secrets.openString(sealed, aadOf.dmLast(row.key));
    }
  ),
  beside(
    {
      table: 'requests',
      column: 'text_sealed',
      plain: 'text',
      also: 'person_id,',
    },
    row => aadOf.request(row.id, row.person_id)
  ),
  beside(
    {
      table: 'replies',
      column: 'text_sealed',
      plain: 'text',
      also: 'request_id,',
    },
    row => aadOf.reply(row.id, row.request_id)
  ),
  beside(
    {
      table: 'web_chat_messages',
      column: 'text_sealed',
      plain: 'text',
      also: 'person_id,',
    },
    row => aadOf.chat(row.person_id)
  ),
  beside(
    {
      table: 'web_chat_conversations',
      column: 'title_sealed',
      plain: 'title',
      also: 'person_id,',
    },
    row => aadOf.title(row.person_id, row.id)
  ),
  beside(
    { table: 'web_chat_uploads', column: 'original_sealed', plain: 'original' },
    row => aadOf.upload(row.id)
  ),
  place(
    `SELECT id, CAST(parts AS TEXT) AS parts FROM web_chat_messages WHERE CAST(parts AS TEXT) LIKE '%"sealed"%'`,
    row => `web_chat_messages ${row.id}`,
    (secrets, row) => {
      for (const part of fromJson(row.parts, [])) {
        if (part.sealed) {
          secrets.openString(part.sealed, aadOf.upload(part.uploadId));
        }
      }
    }
  ),
];

/** The columns of the database that hold encrypted bytes or text. */
export const SEALED_COLUMNS = [
  'secrets.ciphertext',
  'memories.ciphertext',
  'memory_versions.ciphertext',
  'push_devices.sealed',
  'requests.text_sealed',
  'replies.text_sealed',
  'web_chat_messages.text_sealed',
  'web_chat_conversations.title_sealed',
  'web_chat_uploads.original_sealed',
];

/**
 * Opens every encrypted value once. What is opened is thrown away.
 *
 * @param {Store} store - The database
 * @param {Secrets} secrets - The master key
 * @returns {Promise<{ opened: number, unreadable: string[] }>} How many rows
 * opened, and those that did not
 */
export const openSealed = async (store, secrets) => {
  let opened = 0;
  /** @type {string[]} */
  const unreadable = [];

  for (const { sql, open, name } of PLACES) {
    const rows = await store.all(sql);

    for (const row of rows) {
      try {
        open(secrets, row);
        opened += 1;
      } catch {
        unreadable.push(name(row));
      }
    }
  }

  return { opened, unreadable };
};
