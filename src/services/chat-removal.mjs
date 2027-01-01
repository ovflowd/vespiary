/**
 * Taking chat accounts away from a person because nothing shows that they are
 * theirs: at the upgrade that ended typed ids, and at a person's first passkey.
 * What still addresses a removed account goes with it, and a note of what went
 * is kept until the person was told.
 */

import { VespiaryError } from '#core/errors.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { record } from './audit.mjs';
import { newIds, normalizeId } from './identity-names.mjs';
import { accountName, accountsOf } from './identity-proofs.mjs';
import { setValue } from './kv.mjs';

/** @import { Queryable, Row } from '#store/types.d.ts' */
/** @import { Identities, Person, ServiceDeps } from './types.d.ts' */

/** @typedef {'upgrade' | 'passkey'} Why */
/** @typedef {{ at: number, why: Why, accounts: string[], told: boolean }} Removal */

/** One note per person, by their id. */
export const REMOVED_NAMESPACE = 'chat-accounts-removed';

/** Marks the refusal of a typed id for somebody who can sign in. */
export const TYPED_CHAT = 'typed-chat-account';

/** How to get an account back, said wherever a removal is. */
export const RELINK =
  'To link it again, make a link code under Profile on the dashboard and send /link <code> from that account, in a private message to the bot.';

/**
 * @param {Queryable} db - The store or a transaction
 * @param {string} personId - The person
 * @returns {Promise<boolean>} Whether they have a passkey
 */
const canSignIn = async (db, personId) => {
  const row = await db.get(
    'SELECT id FROM webauthn_credentials WHERE person_id = ? LIMIT 1',
    [personId]
  );

  return Boolean(row);
};

/**
 * Refuses to write down a chat id for somebody who can sign in, from anywhere:
 * they link their own.
 *
 * @param {Queryable} db - The write's transaction
 * @param {Pick<Person, 'id' | 'name' | 'identities'>} person - As they are
 * @param {Identities} next - The ids they would have
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_FORBIDDEN`
 */
export const assertMayType = async (db, person, next) => {
  if (!newIds(person.identities, next)) {
    return;
  }

  const signsIn = await canSignIn(db, person.id);

  if (signsIn) {
    throw new VespiaryError(
      'E_FORBIDDEN',
      `${person.name} can sign in, so only they link their chat accounts: Link code under Profile, then \`/link <code>\` from the account`,
      { details: { reason: TYPED_CHAT } }
    );
  }
};

/**
 * @param {Queryable} db - The transaction
 * @param {string} personId - Whose account
 * @param {{ platform: string, id: string }[]} gone - The accounts
 * @returns {Promise<void>} Without the private chats a bot had confirmed, and
 * the last words sent to the person, which a new account must not be shown
 */
const forgetContext = async (db, personId, gone) => {
  for (const { platform, id } of gone) {
    await db.run(
      "DELETE FROM kv WHERE namespace = 'private-chat' AND key = ?",
      [`${personId}:${platform}:${id}`]
    );
  }

  const sent = await db.all(
    "SELECT key FROM kv WHERE namespace = 'messaging-dm-last'"
  );

  for (const { key } of sent) {
    if (String(key).endsWith(`:${personId}`)) {
      await db.run(
        "DELETE FROM kv WHERE namespace = 'messaging-dm-last' AND key = ?",
        [key]
      );
    }
  }
};

/**
 * Closes a request that came from a removed account, with no answer left to
 * send and no private chat to send one to.
 *
 * @param {Queryable} db - The transaction
 * @param {Row} request - Its id and kind of chat
 * @param {number} now - The time
 * @returns {Promise<void>}
 */
const endRequest = async (db, { id, chat_kind: kind }, now) => {
  await db.run(
    'UPDATE replies SET delivered_at = ? WHERE request_id = ? AND delivered_at IS NULL',
    [now, id]
  );
  await db.run(
    "UPDATE requests SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ? AND status = 'open'",
    [now, now, id]
  );

  if (kind === 'dm') {
    await db.run('UPDATE requests SET chat_id = NULL WHERE id = ?', [id]);
    await db.run(
      "DELETE FROM kv WHERE namespace = 'messaging-request-message' AND key = ?",
      [id]
    );
  }
};

/**
 * Ends a person's chat requests that no account they keep sent. One whose
 * sender is no longer known counts as not theirs.
 *
 * @param {Queryable} db - The transaction
 * @param {string} personId - The person
 * @param {{ platform: string, id: string }[]} kept - The accounts they keep
 * @param {number} now - The time
 * @returns {Promise<void>}
 */
const endRequests = async (db, personId, kept, now) => {
  const theirs = new Set(
    kept.map(({ platform, id }) => normalizeId(platform, id))
  );
  const requests = await db.all(
    `SELECT r.id, r.chat_kind, k.value AS origin FROM requests r
     LEFT JOIN kv k ON k.namespace = 'messaging-request-message' AND k.key = r.id
     WHERE r.person_id = ? AND r.source = 'chat' AND r.channel_id <> 'web'`,
    [personId]
  );

  for (const request of requests) {
    const sender = String(fromJson(request.origin, {}).platformId ?? '');

    if (!theirs.has(sender) && !theirs.has(normalizeId('whatsapp', sender))) {
      await endRequest(db, request, now);
    }
  }
};

/**
 * Keeps what went, added to what the person has not been told of yet.
 *
 * @param {Queryable} db - The transaction
 * @param {string} personId - The person
 * @param {Omit<Removal, 'told'>} removal - What went now
 * @returns {Promise<void>}
 */
const note = async (db, personId, removal) => {
  const row = await db.get(
    'SELECT value FROM kv WHERE namespace = ? AND key = ?',
    [REMOVED_NAMESPACE, personId]
  );
  const before = row ? fromJson(row.value, null) : null;
  const accounts = [
    ...(before && !before.told ? before.accounts : []),
    ...removal.accounts,
  ];
  const value = JSON.stringify({ ...removal, accounts, told: false });

  await db.run(
    `INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [REMOVED_NAMESPACE, personId, value, removal.at]
  );
};

/**
 * @param {unknown} column - A JSON column keyed by account
 * @param {Set<string>} keys - The accounts that stay
 * @returns {Record<string, unknown>} It with only those
 */
const onlyKeys = (column, keys) =>
  Object.fromEntries(
    Object.entries(fromJson(column, {})).filter(([key]) => keys.has(key))
  );

/**
 * @param {Row} row - A `people` row
 * @param {Set<string>} keys - The proof keys of the accounts that stay
 * @returns {[unknown, unknown, unknown]} Its identities, their names and their
 * proofs with only those
 */
const keptColumns = (row, keys) => {
  /** @type {Record<string, string[]>} */
  const identities = {};

  for (const { platform, id, key } of accountsOf(
    fromJson(row.identities, {})
  )) {
    if (keys.has(key)) {
      (identities[platform] ??= []).push(id);
    }
  }

  return [
    identities,
    onlyKeys(row.identity_names, keys),
    onlyKeys(row.identity_proofs, keys),
  ];
};

/**
 * Removes the accounts of a person that do not stay, inside a transaction.
 *
 * @param {Queryable} db - The transaction
 * @param {string} personId - The person
 * @param {{ keep: Set<string>, why: Why, now: number }} options - Which stay,
 * by `proofKey`, why the others go and when
 * @returns {Promise<{ platform: string, id: string }[]>} Those removed
 */
export const removeChatAccounts = async (db, personId, { keep, why, now }) => {
  const row = await db.get(
    'SELECT identities, identity_names, identity_proofs FROM people WHERE id = ?',
    [personId]
  );
  const all = accountsOf(fromJson(row?.identities, {}));
  const gone = all.filter(({ key }) => !keep.has(key));

  if (!row || !gone.length) {
    return [];
  }

  const kept = all.filter(({ key }) => keep.has(key));
  const columns = keptColumns(row, keep);

  await db.run(
    'UPDATE people SET identities = ?, identity_names = ?, identity_proofs = ? WHERE id = ?',
    [...columns.map(toJson), personId]
  );
  await forgetContext(db, personId, gone);
  await endRequests(db, personId, kept, now);
  await note(db, personId, {
    at: now,
    why,
    accounts: gone.map(accountName),
  });

  return gone;
};

/**
 * @param {string} personId - Whose account went
 * @param {{ platform: string, id: string }} account - The account
 * @param {Why} why - Why
 * @returns {{ actor: string, via: string, action: string, target: string, data: unknown }}
 * The audit entry for it: people will ask why notices stopped
 */
export const removalEntry = (personId, { platform, id }, why) => ({
  actor: 'vespiary',
  via: 'daemon',
  action: 'person.unlink',
  target: personId,
  data: { platform, id, why },
});

/**
 * Before a person gets their first passkey: whatever somebody else linked to
 * them goes, or it would act as them without their knowing.
 *
 * @param {ServiceDeps} deps - The store and clock, inside a transaction
 * @param {string} personId - Who is about to be able to sign in
 * @returns {Promise<void>}
 */
export const removeBeforeSignIn = async (deps, personId) => {
  const { store, clock } = deps;
  const signsIn = await canSignIn(store, personId);

  if (signsIn) {
    return;
  }

  const row = await store.get(
    'SELECT identity_proofs FROM people WHERE id = ?',
    [personId]
  );
  const proofs = fromJson(row?.identity_proofs, {});

  const own = Object.keys(proofs).filter(key => proofs[key].own);

  const gone = await removeChatAccounts(store, personId, {
    keep: new Set(own),
    why: 'passkey',
    now: clock.now(),
  });

  for (const account of gone) {
    await record(deps, removalEntry(personId, account, 'passkey'));
  }
};

/**
 * @param {Row} row - A kv row of a note
 * @returns {{ personId: string, removal: Removal }} Whose it is, and what it says
 */
const toNote = ({ key, value }) => ({
  personId: String(key),
  removal: fromJson(value, {}),
});

/**
 * @param {ServiceDeps} deps - The store and master key
 * @returns {Promise<{ personId: string, removal: Removal }[]>} Every note
 */
const chatRemovals = async ({ store }) => {
  const rows = await store.all(
    'SELECT key, value FROM kv WHERE namespace = ?',
    [REMOVED_NAMESPACE]
  );

  return rows.map(toNote);
};

/**
 * @param {ServiceDeps} deps - The store
 * @param {string} personId - The person
 * @param {Removal} removal - What they were told of
 * @returns {Promise<void>}
 */
const markRemovalTold = (deps, personId, removal) =>
  setValue(deps, {
    namespace: REMOVED_NAMESPACE,
    key: personId,
    value: { ...removal, told: true },
  });

/** What the people service does with removals. */
export const removalOperations = { chatRemovals, markRemovalTold };
