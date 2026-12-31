/**
 * What is known of how each chat identity of a person got there, kept beside
 * them in `people.identity_proofs`: since when, whether a `/link` code was sent
 * from the account, and whether the person has been told. Only a proven one may
 * approve from chat.
 */

import { platformLabel } from '#messaging/model.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { nameKey, normalizeId } from './identity-names.mjs';
import { lockPeople } from './people-basics.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Identities, Person, Platform, ServiceDeps } from './types.d.ts' */

/**
 * `own` when the person themselves, or the server, made the code.
 *
 * @typedef {{ at: number, proven: boolean, told: boolean, own?: boolean }} Proof
 */
/** @typedef {{ platform: Platform, id: string, at: number, proven: boolean }} ChatAccount */

/** How much of an id names an account without giving it away. */
const ID_SHOWN = 4;

/**
 * @param {Pick<ChatAccount, 'platform' | 'id'>} account - The account
 * @returns {string} Such as `WhatsApp account ending 4567`
 */
export const accountName = ({ platform, id }) =>
  `${platformLabel(platform)} account ending ${id.replace(/@.*/, '').slice(-ID_SHOWN)}`;

/**
 * The key an identity's proof is stored under, whatever spelling it came in.
 *
 * @param {string} platform - The chat platform
 * @param {string} id - The id on it
 * @returns {string} `platform:id`
 */
export const proofKey = (platform, id) =>
  nameKey(platform, normalizeId(platform, id));

/**
 * @param {Identities} identities - Chat ids by platform
 * @returns {{ platform: Platform, id: string, key: string }[]} Each of them
 */
export const accountsOf = identities =>
  Object.entries(identities).flatMap(([platform, ids]) =>
    (ids ?? []).map(id => ({
      platform: /** @type {Platform} */ (platform),
      id,
      key: proofKey(platform, id),
    }))
  );

/**
 * @param {Row} row - A `people` row
 * @returns {Record<string, Proof>} Its proofs, by key
 */
const proofsOf = row => fromJson(row.identity_proofs, {});

/**
 * @param {Row} row - The `people` row
 * @returns {string[]} The keys of the identities they hold that are proven
 */
export const provenOf = row => {
  const proofs = proofsOf(row);

  return accountsOf(fromJson(row.identities, {}))
    .filter(({ key }) => proofs[key]?.proven)
    .map(({ key }) => key);
};

/**
 * @param {ServiceDeps} deps - The store
 * @param {string} personId - The person
 * @returns {Promise<Record<string, Proof>>} Their proofs, by key
 */
const readProofs = async ({ store }, personId) => {
  const row = await store.get(
    'SELECT identity_proofs FROM people WHERE id = ?',
    [personId]
  );

  return row ? proofsOf(row) : {};
};

/**
 * @param {ServiceDeps} deps - The store
 * @param {string} personId - The person
 * @param {Record<string, Proof>} proofs - What to keep
 * @returns {Promise<void>}
 */
const writeProofs = async ({ store }, personId, proofs) => {
  await store.run('UPDATE people SET identity_proofs = ? WHERE id = ?', [
    toJson(proofs),
    personId,
  ]);
};

/**
 * Follows a write of a person's identities, inside its transaction: what they
 * no longer hold loses its proof, and what is new has none.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} personId - The person
 * @param {Identities} identities - What they hold now
 * @param {boolean} [newcomer] - Just added, so without any there is nothing to
 * record
 * @returns {Promise<void>}
 */
export const recordIdentities = async (
  deps,
  personId,
  identities,
  newcomer = false
) => {
  if (newcomer && Object.keys(identities).length === 0) {
    return;
  }

  const before = await readProofs(deps, personId);
  const fresh = { at: deps.clock.now(), proven: false, told: false };
  const proofs = Object.fromEntries(
    accountsOf(identities).map(({ key }) => [key, before[key] ?? fresh])
  );

  await writeProofs(deps, personId, proofs);
};

/**
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} personId - Whose it is
 * @param {{ key: string, own: boolean }} code - The `proofKey` of the account
 * that sent the code, and whether the code was the person's own
 * @returns {Promise<void>}
 */
const proveIdentity = async (deps, personId, { key, own }) => {
  const proofs = await readProofs(deps, personId);
  const before = proofs[key];

  if (before?.proven && (before.own || !own)) {
    return;
  }

  proofs[key] = before?.proven
    ? { ...before, own }
    : { at: deps.clock.now(), proven: true, told: false, own };
  await writeProofs(deps, personId, proofs);
};

/**
 * Proves the account a link code came from, inside the redemption's
 * transaction.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {Pick<Person, 'id' | 'provenIdentities'>} person - Who it was linked
 * to, changed to say so
 * @param {string} key - Its `proofKey`
 * @param {{ own: boolean }} code - Whether the person or the server made it
 * @returns {Promise<void>}
 */
export const proveSender = async (deps, person, key, { own }) => {
  await proveIdentity(deps, person.id, { key, own });
  person.provenIdentities = [...new Set([...person.provenIdentities, key])];
};

/**
 * @param {ServiceDeps} deps - The store
 * @param {string} personId - The person
 * @param {number} since - The earliest to list
 * @returns {Promise<ChatAccount[]>} The accounts connected to them since then
 */
export const recentChatAccounts = async (deps, personId, since) => {
  const row = await deps.store.get(
    'SELECT identities, identity_proofs FROM people WHERE id = ?',
    [personId]
  );
  const proofs = row ? proofsOf(row) : {};

  return accountsOf(row ? fromJson(row.identities, {}) : {}).flatMap(
    ({ platform, id, key }) => {
      const proof = proofs[key];

      return proof && proof.at >= since
        ? [{ platform, id, at: proof.at, proven: proof.proven }]
        : [];
    }
  );
};

/**
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<{ personId: string, accounts: ChatAccount[] }[]>} The
 * accounts nobody was told of yet, by person
 */
export const untoldChatAccounts = async ({ store }) => {
  const rows = await store.all(
    'SELECT id, identities, identity_proofs FROM people'
  );

  return rows.flatMap(row => {
    const proofs = proofsOf(row);
    const accounts = accountsOf(fromJson(row.identities, {})).flatMap(
      ({ platform, id, key }) => {
        const proof = proofs[key];

        return proof && !proof.told
          ? [{ platform, id, at: proof.at, proven: proof.proven }]
          : [];
      }
    );

    return accounts.length ? [{ personId: String(row.id), accounts }] : [];
  });
};

/**
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} personId - The person
 * @param {ChatAccount[]} accounts - What they were told of
 * @returns {Promise<void>}
 */
export const markChatAccountsTold = (deps, personId, accounts) =>
  deps.tx.run(async () => {
    await lockPeople(deps);
    const proofs = await readProofs(deps, personId);

    for (const { platform, id, at } of accounts) {
      const proof = proofs[proofKey(platform, id)];

      // Proven while the news of it being typed went out: that is news too.
      if (proof?.at === at) {
        proof.told = true;
      }
    }

    await writeProofs(deps, personId, proofs);
  });

/** What the people service does with proofs beside its own writes. */
export const proofOperations = {
  recentChatAccounts,
  untoldChatAccounts,
  markChatAccountsTold,
};
