import { OAUTH_SCOPE_PREFIX } from '#api/auth/oauth/constants.mjs';
import { fromFlag, fromJson, num } from '#store/columns.mjs';

import { personPrincipal } from './audit.mjs';
import { accessOf, digestOf } from './person-tokens.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { ServiceDeps, TokenPermission } from './types.d.ts' */

const RETIRED_REFUSED =
  'this token has a role and no person, and no longer works since Vespiary 0.3.0';
const MAKE_ONE =
  'make a new one, with `vespiary tokens create --for <name> --allow <permissions>` on the server or under Profile → API tokens';

/**
 * What an old role token may become at most. The other roles were Vespiary's
 * agents, orchestrators, runners and machines.
 *
 * @type {Readonly<Record<string, readonly TokenPermission[]>>}
 */
const CEILINGS = Object.freeze({
  observer: [],
  operator: ['ask', 'request', 'queue', 'steer', 'operate'],
  admin: ['owner'],
});

/** Scopes of the tokens Vespiary makes itself, also on one made by hand. */
const RESERVED = new RegExp(
  `^(?:${OAUTH_SCOPE_PREFIX}|job:|runner:|node:|conform:|orchestrator(?::|$))`
);

/**
 * Whether a token can be turned into a person's, and into one that may what.
 *
 * @param {Row} row - Its row
 * @param {number} now - The time
 * @returns {TokenPermission[] | null} What it may do at most, or null unless
 * it is a retired role token that is neither revoked nor expired
 */
export const convertibleTo = (row, now) => {
  const expiresAt = num(row.expires_at);
  const usable =
    fromFlag(row.retired) &&
    !fromFlag(row.revoked) &&
    !row.person_id &&
    (expiresAt === null || expiresAt > now) &&
    !RESERVED.test(String(row.scope ?? '')) &&
    Object.hasOwn(CEILINGS, String(row.role));

  return usable ? [...(CEILINGS[String(row.role)] ?? [])] : null;
};

/**
 * What the holder of a retired role token is told to do.
 *
 * @param {Row} row - The token's row
 * @param {number} now - The time
 * @returns {string} The refusal
 */
export const retiredRefusal = (row, now) => {
  if (!convertibleTo(row, now)) {
    return `${RETIRED_REFUSED}: ${MAKE_ONE}`;
  }

  const who = personPrincipal(row.owner_id) ? 'whoever made it' : 'an owner';

  return `${RETIRED_REFUSED}: ${who} can convert it, under System → API tokens or with \`vespiary tokens convert ${row.id}\` on the server, or ${MAKE_ONE}`;
};

/**
 * Why a token ends with what its person lost. One that acts as them follows
 * their rights by itself, unless it can do everything an owner can. One with a
 * role of its own ends in both cases: only owners may make those.
 *
 * @param {Row} row - The token
 * @param {{ gone: boolean, owner: boolean }} person - What is left of them
 * @returns {string | null} The reason, or null when it goes on
 */
export const endWith = (row, { gone, owner }) => {
  if (!row.person_id) {
    return owner && !gone
      ? null
      : 'the person who made it is no longer an owner';
  }

  if (gone) {
    return 'its person was removed';
  }

  return owner || !fromJson(row.permissions, []).includes('owner')
    ? null
    : 'its person is no longer an owner';
};

/**
 * Whether a token's secret is stored as a person's: not yet for a converted
 * one that was not used since.
 *
 * @param {Row | undefined} row - The token's row
 * @returns {boolean} True when it is
 */
export const storedAsPerson = row =>
  Boolean(row?.person_id) && !fromFlag(row?.plain_digest);

/**
 * Stores the digest of a converted token as a person's, the first time it
 * works: until then it is stored as before it was converted. A narrowed one
 * keeps the wrapped digest it was given, which older versions do not know.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Row} row - The token's row
 * @param {string | null} secret - Its secret, which matched; null when the
 * token did not let its holder in
 * @returns {Promise<void>}
 */
export const seenAs = async ({ store }, row, secret) => {
  if (secret && fromFlag(row.plain_digest) && !accessOf(row)) {
    await store.run(
      'UPDATE api_tokens SET token_hash = ?, plain_digest = 0 WHERE id = ? AND token_hash = ? AND plain_digest = 1',
      [digestOf(secret, true), row.id, row.token_hash]
    );
  }
};

/**
 * The old role tokens that were turned into people's.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<{ id: string, label: string, convertedAt: number }[]>}
 * Each with when it was
 */
export const converted = async ({ store }) => {
  const rows = await store.all(
    'SELECT id, label, converted_at FROM api_tokens WHERE converted_at IS NOT NULL'
  );

  return rows.map(row => ({
    id: String(row.id),
    label: String(row.label),
    convertedAt: Number(row.converted_at),
  }));
};
