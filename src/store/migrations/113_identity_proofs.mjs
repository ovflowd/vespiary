import { ID_PREFIX } from '#core/constants.mjs';
import { newId } from '#core/ids.mjs';
import { removalEntry, removeChatAccounts } from '#services/chat-removal.mjs';
import { nameKey, normalizeId } from '#services/identity-names.mjs';
import { accountsOf } from '#services/identity-proofs.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { dialects } from './dialect.mjs';

/** @import { MigrationContext, Queryable, Row } from '../types.d.ts' */

// What is known of how each chat identity got there, keyed `platform:id`. An
// account is linked by a `/link` code only from here on: what nothing shows to
// be its person's goes, and so does every code made before.
export const id = '113_identity_proofs';

export const { sqlite, postgres } = dialects(`
ALTER TABLE people ADD COLUMN identity_proofs {{JSON}} NOT NULL DEFAULT '{}';
ALTER TABLE link_codes ADD COLUMN own INTEGER NOT NULL DEFAULT 0;
DELETE FROM link_codes;
`);

/** The longest a link code could live. */
const CODE_LIFE_MS = 7 * 86_400_000;

/**
 * @param {string} platform - The chat platform
 * @param {unknown} account - An id on it, as an audit entry names it
 * @returns {string | null} `platform:id`, or null without one
 */
const keyOf = (platform, account) =>
  typeof account === 'string'
    ? nameKey(platform, normalizeId(platform, account))
    : null;

/**
 * Whether a code sent from an account proved it: the entry of a `/link`, which
 * names the chat account as `platformId`. A typed id is recorded as `id`.
 *
 * @param {Row} entry - An audit entry of a person
 * @param {string} key - The identity
 * @returns {boolean} True for the redemption of a code from that account
 */
const redeemed = (entry, key) => {
  const data = fromJson(entry.data, {});

  return (
    entry.action === 'person.link' &&
    typeof data.channelId === 'string' &&
    keyOf(entry.via, data.platformId) === key
  );
};

/**
 * @param {Row} entry - An audit entry of a person
 * @param {string} key - The identity
 * @returns {boolean} True when it took the identity from them
 */
const removed = (entry, key) => {
  const data = fromJson(entry.data, {});

  if (entry.action === 'person.unlink') {
    return keyOf(data.platform, data.id) === key;
  }

  return (
    entry.action === 'person.update' &&
    Boolean(data.identities) &&
    !Object.entries(data.identities).some(([platform, ids]) =>
      [ids].flat().some(value => keyOf(platform, value) === key)
    )
  );
};

/**
 * Whether every code that could have been the one used was made by the person
 * themselves, signed in, or on the server. Another owner holding their code
 * could have sent it from an account of their own.
 *
 * @param {Row[]} entries - The person's audit entries
 * @param {Row} use - The redemption
 * @returns {boolean} True when the code was theirs
 */
const ownCode = (entries, use) => {
  const codes = entries.filter(
    entry =>
      entry.action === 'person.link-code' &&
      Number(entry.at) <= Number(use.at) &&
      Number(entry.at) >= Number(use.at) - CODE_LIFE_MS
  );

  return (
    codes.length > 0 &&
    codes.every(
      code =>
        code.via === 'socket' ||
        (code.via === 'web' && code.actor_person_id === code.target)
    )
  );
};

/**
 * @param {Row[]} entries - The person's audit entries, oldest first
 * @param {string} key - The identity
 * @returns {boolean} Whether the log shows that they proved it, and held it
 * ever since
 */
const provenBy = (entries, key) => {
  const since = entries.findLastIndex(entry => removed(entry, key));

  return entries
    .slice(since + 1)
    .some(entry => redeemed(entry, key) && ownCode(entries, entry));
};

/**
 * @param {Queryable} db - The migration's transaction
 * @param {unknown} personId - Whose accounts
 * @param {{ platform: string, id: string }[]} gone - Those removed
 * @param {number} now - When
 * @returns {Promise<void>} With an audit entry for each
 */
const audit = async (db, personId, gone, now) => {
  for (const account of gone) {
    const entry = removalEntry(String(personId), account, 'upgrade');
    await db.run(
      'INSERT INTO audit (id, at, actor, via, action, target, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [
        newId(ID_PREFIX.audit),
        now,
        entry.actor,
        entry.via,
        entry.action,
        entry.target,
        toJson(entry.data),
      ]
    );
  }
};

/**
 * Keeps the accounts the audit log shows their person to have proved, none of
 * them news, and removes every other one.
 *
 * @param {Queryable} db - The migration's transaction
 * @param {Pick<MigrationContext, 'now'>} context - When it runs
 * @returns {Promise<void>}
 */
export const backfill = async (db, { now }) => {
  const people = await db.all('SELECT id, identities FROM people');

  for (const person of people) {
    const entries = await db.all(
      `SELECT at, via, action, target, actor_person_id, data FROM audit
       WHERE target = ? AND action IN ('person.link', 'person.link-code', 'person.unlink', 'person.update')
       ORDER BY at, publication`,
      [person.id]
    );
    const keys = accountsOf(fromJson(person.identities, {})).map(
      ({ key }) => key
    );
    const proven = new Set(keys.filter(key => provenBy(entries, key)));
    const proofs = Object.fromEntries(
      [...proven].map(key => [
        key,
        { at: 0, proven: true, told: true, own: true },
      ])
    );

    await db.run('UPDATE people SET identity_proofs = ? WHERE id = ?', [
      toJson(proofs),
      person.id,
    ]);
    const gone = await removeChatAccounts(db, person.id, {
      keep: proven,
      why: 'upgrade',
      now,
    });
    await audit(db, person.id, gone, now);
  }
};
