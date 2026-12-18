import { ID_PREFIX } from '#core/constants.mjs';
import { newId } from '#core/ids.mjs';

/** @import { MigrationContext, Queryable, Row } from '../types.d.ts' */

// Passkeys and invites belong to a person, and go with them. Passkeys stored
// before have none: they go to the owner (the first person with the owner
// role), or to an owner named after the first passkey when nobody has the
// role. Open invites go to the owner too, so the passkey one of them adds
// belongs to somebody. Nothing is deleted. A cluster member still on an older
// version keeps storing passkeys and invites without a person during a
// rolling upgrade, so the backfill runs again at every start. Then it gives
// the owner only the passkeys stored before the migration ran (one a member
// wrote while it ran): a later one may be the passkey of whoever an owner
// invited, whatever their roles, which an older member stored without its
// person, so it stays without one, and reads only, until an owner moves it.
// Invites without a person can only come from an older member, where only
// an admin makes them, so they still go to the owner.
export const id = '009_person_passkeys';
export const repeatBackfill = true;

const DDL = `
ALTER TABLE webauthn_credentials ADD COLUMN person_id TEXT REFERENCES people (id) ON DELETE CASCADE;
ALTER TABLE registration_invites ADD COLUMN person_id TEXT REFERENCES people (id) ON DELETE CASCADE;
CREATE INDEX webauthn_credentials_person ON webauthn_credentials (person_id);
CREATE INDEX registration_invites_person ON registration_invites (person_id);
`;

export const sqlite = DDL;
export const postgres = DDL;

/** What a person's name may hold: as `personName` in the people service. */
const NAME_LIMIT = 64;
const NOT_IN_NAME = /[^\p{L}\p{N} ._'-]+/gu;
const LEADING = /^[^\p{L}\p{N}]+/u;
const FALLBACK_NAME = 'Owner';

/**
 * A JSON column's value: text on SQLite, already parsed on PostgreSQL.
 *
 * @param {unknown} value - The column's value
 * @param {any} fallback - What a missing value reads as
 * @returns {any} The parsed value
 */
const parsed = (value, fallback) => {
  if (value === null || value === undefined) {
    return fallback;
  }

  return typeof value === 'string' ? JSON.parse(value) : value;
};

/**
 * The longest start of a text within a length, never half a character: the
 * people service counts UTF-16 code units, as `String#length` does.
 *
 * @param {string} text - The text
 * @param {number} limit - The most code units to keep
 * @returns {string} The start, without a space at its end
 */
const cut = (text, limit) => {
  let kept = '';

  for (const char of text) {
    if (kept.length + char.length > limit) {
      break;
    }

    kept += char;
  }

  return kept.trimEnd();
};

/**
 * A person's name made from a passkey's: characters a name may not hold
 * become spaces, as the people service would accept it.
 *
 * @param {string | undefined} label - The passkey's name
 * @returns {string} The name, or `Owner` when nothing is left of it
 */
export const nameFromLabel = label => {
  const name = (label ?? '')
    .replaceAll(NOT_IN_NAME, ' ')
    .replace(LEADING, '')
    .replaceAll(/\s+/g, ' ')
    .trim();

  return cut(name, NAME_LIMIT) || FALLBACK_NAME;
};

/**
 * A name nobody has yet, as a name or an alias in any case: `Mac`, then
 * `Mac 2`, `Mac 3`... A long name is cut to make room for the number.
 *
 * @param {string} wanted - The name to start from
 * @param {Row[]} people - Everyone's names and aliases
 * @returns {string} The free name
 */
const freeName = (wanted, people) => {
  const taken = new Set(
    people.flatMap(row =>
      [row.name, ...parsed(row.aliases, [])].map(name =>
        String(name).toLowerCase()
      )
    )
  );
  let name = wanted;

  for (let n = 2; taken.has(name.toLowerCase()); n++) {
    name = `${cut(wanted, NAME_LIMIT - String(n).length - 1)} ${n}`;
  }

  return name;
};

/**
 * The owner the passkeys go to: the first person with the owner role, or a
 * new owner named after the first passkey, or the first invite without one.
 *
 * @param {Queryable} db - The migration's transaction
 * @param {string | undefined} label - The name to give a new owner
 * @param {number} now - The time
 * @returns {Promise<string>} The owner's id
 */
const ownerId = async (db, label, now) => {
  const people = await db.all(
    'SELECT id, name, aliases, roles FROM people ORDER BY created_at, id'
  );
  const owner = people.find(row => parsed(row.roles, []).includes('owner'));

  if (owner) {
    return owner.id;
  }

  const created = newId(ID_PREFIX.person, now);

  await db.run(
    `INSERT INTO people (id, name, roles, aliases, description, identities, prefer_dm, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      created,
      freeName(nameFromLabel(label), people),
      JSON.stringify(['owner']),
      '[]',
      '',
      '{}',
      0,
      now,
    ]
  );

  return created;
};

/**
 * When this migration was applied, or null while it is being applied.
 *
 * @param {Queryable} db - The migration's transaction
 * @returns {Promise<number | null>} The time
 */
const appliedAt = async db => {
  const row = await db.get(
    'SELECT applied_at FROM schema_migrations WHERE id = ?',
    [id]
  );

  return row ? Number(row.applied_at) : null;
};

/**
 * Gives every passkey and open invite without a person to the owner; once
 * the migration was applied, only the passkeys stored before that.
 *
 * @param {Queryable} db - The migration's transaction
 * @param {MigrationContext} context - The time
 * @returns {Promise<void>}
 */
export const backfill = async (db, context) => {
  const applied = await appliedAt(db);
  const [passkeysOf, params] =
    applied === null
      ? ['person_id IS NULL', []]
      : ['person_id IS NULL AND created_at <= ?', [applied]];
  const passkey = await db.get(
    `SELECT user_label FROM webauthn_credentials WHERE ${passkeysOf} ORDER BY created_at, id`,
    params
  );
  const invite = await db.get(
    'SELECT label FROM registration_invites WHERE person_id IS NULL ORDER BY expires_at'
  );

  if (!passkey && !invite) {
    return;
  }

  const owner = await ownerId(
    db,
    passkey?.user_label ?? invite?.label,
    context.now
  );

  await db.run(
    `UPDATE webauthn_credentials SET person_id = ? WHERE ${passkeysOf}`,
    [owner, ...params]
  );
  await db.run(
    'UPDATE registration_invites SET person_id = ? WHERE person_id IS NULL',
    [owner]
  );
};
