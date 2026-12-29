import { timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import {
  KV as OAUTH_KV,
  OAUTH_SCOPE_PREFIX,
} from '#api/auth/oauth/constants.mjs';
import {
  forbidden,
  notFound,
  TOKEN_REFUSED,
  unauthenticated,
} from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromFlag, fromJson, num } from '#store/columns.mjs';
import { whereClause } from '#store/sql.mjs';

import { personPrincipal, record, tokenPrincipal } from './audit.mjs';
import {
  FORWARDS,
  JOIN_CODES,
  LAST_USED_RESOLUTION_MS,
  TOKEN_BINDINGS,
  TOKEN_PLATFORMS,
  TOKEN_RETENTION_MS,
  TOKEN_ROLES,
} from './constants.mjs';
import { lockPeople } from './people-checks.mjs';
import {
  createFor,
  createOAuth,
  digestOf,
  holderOf,
  insertToken,
} from './person-tokens.mjs';

/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   ApiToken,
 *   ServiceDeps,
 *   TokenIdentity,
 *   TokenRole,
 *   TokensService,
 *   BoundOperations,
 * } from './types.d.ts'
 */

const TOKEN_FORMAT = /^vsp_([a-z]+_[0-9a-z]+)_([A-Za-z0-9_-]{20,})$/;

const createSchema = z.strictObject({
  ownerId: z.string().optional(),
  label: z.string().trim().min(1).max(200),
  role: z.enum(TOKEN_ROLES),
  ttl: z.number().int().min(1000).nullable().optional(),
  scope: z.string().min(1).max(200).nullable().optional(),
});

/**
 * Maps an `api_tokens` row.
 *
 * @param {Row} row - The row
 * @returns {ApiToken} The token, without its digest
 */
const toToken = row => ({
  id: row.id,
  label: row.label,
  // The role stored with a person's token is for older versions only.
  role: row.permissions ? null : row.role,
  scope: row.scope ?? null,
  createdAt: Number(row.created_at),
  lastUsedAt: num(row.last_used_at),
  expiresAt: num(row.expires_at),
  revoked: fromFlag(row.revoked),
  permissions: fromJson(row.permissions, null),
  ...(row.holder_id && {
    person: { id: row.holder_id, name: row.owner_name },
  }),
  ...(row.job_id
    ? { job: { id: row.job_id, title: row.job_title, state: row.job_state } }
    : {}),
});

/**
 * Refuses a token for someone who is not an owner, inside the transaction
 * that stores it: the request may have been let in just before they lost the
 * role, and `lockPeople` makes the two wait for each other.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} personId - Who the token would belong to
 * @returns {Promise<void>}
 */
const assertMayOwn = async (deps, personId) => {
  await lockPeople(deps);

  const person = await deps.store.get('SELECT roles FROM people WHERE id = ?', [
    personId,
  ]);

  if (!fromJson(person?.roles, []).includes('owner')) {
    throw forbidden('only an owner can create API tokens');
  }
};

/**
 * Creates a token; the token itself is returned only here. One for a person
 * needs them to be an owner, unless it is an OAuth one: anyone may sign in a
 * client that only reads.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {z.input<typeof createSchema>} input - Label, role, scope, and the
 * ttl in ms (null: never expires)
 * @returns {Promise<{ id: string, token: string, role: TokenRole,
 * label: string, expiresAt: number | null }>} The token and its metadata
 */
export const create = async (deps, input) => {
  const data = parseInput(createSchema, input, 'token');
  const personId = data.scope?.startsWith(OAUTH_SCOPE_PREFIX)
    ? null
    : personPrincipal(data.ownerId);

  const created = await deps.tx.run(async () => {
    if (personId) {
      await assertMayOwn(deps, personId);
    }

    return insertToken(deps, data);
  });

  return { ...created, role: data.role };
};

/**
 * A token as its caller is let in: with its person, if it is somebody's.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {Row} row - The token's row
 * @returns {Promise<TokenIdentity | null>} Its identity, or null once it is
 * revoked, expired or its person's rights ended it
 */
const identityOf = async (deps, row) => {
  const expiresAt = num(row.expires_at);

  if (
    fromFlag(row.revoked) ||
    (expiresAt !== null && expiresAt <= deps.clock.now())
  ) {
    return null;
  }

  const holder = await holderOf(deps, row);

  return (
    holder && {
      id: row.id,
      ...(row.owner_id ? { ownerId: row.owner_id } : {}),
      role: row.role,
      label: row.label,
      scope: row.scope ?? null,
      expiresAt,
      ...holder,
    }
  );
};

/**
 * Checks a bearer token, comparing digests in constant time (also for
 * unknown ids), and notes its use.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} token - The bearer token
 * @returns {Promise<TokenIdentity | null>} The token's identity, or null when
 * it is malformed, unknown, revoked or expired, or its person is gone
 */
const verify = async (deps, token) => {
  const { store, clock } = deps;
  const [, id, secret] = TOKEN_FORMAT.exec(token) ?? [];

  if (!id || !secret) {
    return null;
  }

  const row = await store.get('SELECT * FROM api_tokens WHERE id = ?', [id]);
  const expected = Buffer.from(row?.token_hash ?? digestOf('missing'), 'hex');
  const equal = timingSafeEqual(
    expected,
    Buffer.from(digestOf(secret, Boolean(row?.person_id)), 'hex')
  );

  if (!row || !equal) {
    return null;
  }

  const identity = await identityOf(deps, row);
  const now = clock.now();

  if (
    identity &&
    (row.last_used_at === null ||
      now - Number(row.last_used_at) >= LAST_USED_RESOLUTION_MS)
  ) {
    await store.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', [
      now,
      id,
    ]);
  }

  return identity;
};

/**
 * Reads a live token by its id, without noting a use: for a check of a stream
 * it already let in, or of an answer it gives.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - The token
 * @returns {Promise<TokenIdentity | null>} Its identity, or null once it ended
 */
export const lookup = async (deps, id) => {
  const row = await deps.store.get('SELECT * FROM api_tokens WHERE id = ?', [
    id,
  ]);

  return row ? identityOf(deps, row) : null;
};

/**
 * Refuses a token that ended since its request was let in, inside the
 * transaction that acts on it.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - The token
 * @returns {Promise<void>}
 */
export const assertTokenLive = async ({ store, clock }, id) => {
  const row = await store.get(
    'SELECT id FROM api_tokens WHERE id = ? AND revoked = 0 AND (expires_at IS NULL OR expires_at > ?)',
    [id, clock.now()]
  );

  if (!row) {
    throw unauthenticated(TOKEN_REFUSED);
  }
};

/**
 * Who a listed token was made by, or whose it is. Tokens from before that was
 * recorded, and those made with one of them, name nobody.
 *
 * @param {Row} row - The row, with its owner's name
 * @returns {string | null} The person's name, `cli`, or null when unknown
 */
const creatorOf = row =>
  row.owner_name ?? (row.owner_id === 'cli' ? 'cli' : null);

/**
 * Lists tokens, newest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ includeRevoked?: boolean, personId?: string }} [query] - Whether
 * to list revoked tokens too, and the person whose own alone are listed: not
 * those of the machines and MCP clients they let in
 * @returns {Promise<ApiToken[]>} The tokens
 */
const list = async ({ store }, query = {}) => {
  const { where, params } = whereClause([
    !query.includeRevoked && ['t.revoked = 0'],
    query.personId && [
      "(t.person_id = ? OR (t.owner_id = ? AND t.scope IS NULL AND t.role <> 'node'))",
      query.personId,
      query.personId,
    ],
  ]);
  const rows = await store.all(
    `SELECT t.id, t.label, t.role, t.scope, t.created_at, t.last_used_at,
            t.expires_at, t.revoked, t.owner_id, t.permissions,
            p.id AS holder_id, p.name AS owner_name,
            j.id AS job_id, j.title AS job_title, j.state AS job_state
       FROM api_tokens t
       LEFT JOIN people p ON p.id = COALESCE(t.person_id, t.owner_id)
       LEFT JOIN jobs j ON j.id = substr(t.scope, 5) AND t.scope = 'job:' || j.id
       ${where}
       ORDER BY t.created_at DESC`,
    params
  );

  return rows.map(row => ({ ...toToken(row), createdBy: creatorOf(row) }));
};

/**
 * Reads a token's metadata.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The token id
 * @returns {Promise<ApiToken>} The token
 */
const get = async ({ store }, id) => {
  const row = await store.get('SELECT * FROM api_tokens WHERE id = ?', [id]);

  if (!row) {
    throw notFound(`token ${id} not found`);
  }

  return toToken(row);
};

const REVOKE = 'UPDATE api_tokens SET revoked = 1 WHERE';
const REVOKE_SCOPE = `${REVOKE} scope = ? AND revoked = 0`;

/**
 * Marks a token revoked; verification refuses it from then on.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The token id
 * @returns {Promise<void>}
 */
const revoke = async ({ store, events, tx }, id) => {
  const result = await store.run(`${REVOKE} id = ?`, [id]);

  if (result.changes === 0) {
    throw notFound(`token ${id} not found`);
  }
  events.revoke(`token:${id}`);
  await tx.changed('token');
};

/**
 * Revokes every token with a scope, such as a finished job's agent token.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} scope - The scope
 * @returns {Promise<number>} How many tokens were revoked
 */
const revokeScope = async ({ store, events, tx }, scope) => {
  const { changes } = await store.run(REVOKE_SCOPE, [scope]);

  events.revoke(`scope:${scope}`);
  if (changes > 0) {
    await tx.changed('token');
  }
  return changes;
};

/**
 * What MCP clients hold after somebody signed them in.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<{ accessTokenId?: string, clientId?: string, approvedById?: string | null }[]>}
 * The grants
 */
export const grants = async ({ store }) => {
  const rows = await store.all('SELECT value FROM kv WHERE namespace = ?', [
    OAUTH_KV.refresh,
  ]);

  return rows.map(row => fromJson(row.value, {}));
};

/**
 * The access tokens MCP clients hold through a grant. These follow whoever
 * approved the grant by its own rules (`followApprover`). The grant names its
 * token, which a scope anyone could once pick does not prove.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Set<string | undefined>>} The token ids
 */
const grantedTokens = async deps => {
  const held = await grants(deps);

  return new Set(held.map(({ accessTokenId }) => accessTokenId));
};

/**
 * Whose programs asked for something. The tokens Vespiary gives its agents and
 * machines are nobody's.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string | null} asker - Who asked, as `askerOf` tells it
 * @returns {Promise<(string | null)[] | null>} The people, null in it for
 * nobody; null when the token or client that asked is gone
 */
export const peopleBehind = async (deps, asker) => {
  if (asker?.startsWith(OAUTH_SCOPE_PREFIX)) {
    const held = await grants(deps);
    const own = held.filter(
      ({ clientId }) => `${OAUTH_SCOPE_PREFIX}${clientId}` === asker
    );

    return own.length > 0
      ? own.map(({ approvedById }) => approvedById ?? null)
      : null;
  }

  const id = tokenPrincipal(asker);

  if (!id) {
    return [personPrincipal(asker)];
  }

  const row = await deps.store.get(
    'SELECT person_id, owner_id FROM api_tokens WHERE id = ?',
    [id]
  );

  return row ? [row.person_id ?? row.owner_id] : null;
};

/**
 * Whether a machine joined with a token: revoking it would take that machine
 * offline. A `node:<id>` scope is set before any machine joins, so there only
 * a used token counts.
 *
 * @param {Row} row - The token, with the node it is bound to
 * @returns {boolean} True when one did
 */
const isJoined = row =>
  row.role === 'node' &&
  (row.bound_node !== null ||
    (row.scope?.startsWith('node:') && row.last_used_at !== null));

/**
 * Revokes and audits tokens inside a transaction; what they opened ends once
 * it commits. Call it last there: on postgres an audit row locks the audit
 * counter until commit, and other transactions take that lock after those on
 * jobs.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {Row[]} rows - The tokens: their id, label and role
 * @param {(row: Row) => { reason: string } & Record<string, unknown>} why - Why
 * a token ends, for the audit log
 * @returns {Promise<number>} How many tokens were revoked
 */
export const revokeAudited = async (deps, rows, why) => {
  const { store, tx, events } = deps;

  // One by one: a list of ids could pass sqlite's limit of bound values.
  for (const row of rows) {
    await store.run(`${REVOKE} id = ?`, [row.id]);
  }

  for (const row of rows) {
    await record(deps, {
      actor: 'vespiary',
      via: 'daemon',
      action: 'token.revoke',
      target: row.id,
      data: {
        label: row.label,
        ...(row.person_id
          ? { permissions: fromJson(row.permissions, []) }
          : { role: row.role }),
        ...why(row),
      },
    });
    tx.onCommit(() => events.revoke(`token:${row.id}`));
  }

  return rows.length;
};

/**
 * Revokes the live tokens of some people, as the last step of a transaction.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {(row: Row) => string | null} endOf - Why a token ends, or null while
 * it does not
 * @returns {Promise<number>} How many tokens were revoked
 */
const revokeOwned = async (deps, endOf) => {
  const { store, clock } = deps;
  const rows = await store.all(
    `SELECT t.id, t.label, t.role, t.scope, t.owner_id, t.person_id,
            t.permissions, t.last_used_at, b.value AS bound_node
       FROM api_tokens t
       LEFT JOIN kv b ON b.namespace = ? AND b.key = t.id
      WHERE t.revoked = 0
        AND (t.owner_id IS NOT NULL OR t.person_id IS NOT NULL)
        AND (t.expires_at IS NULL OR t.expires_at > ?)`,
    [TOKEN_BINDINGS, clock.now()]
  );
  const granted = await grantedTokens(deps);
  const ending = rows.filter(
    row => endOf(row) && !granted.has(row.id) && !isJoined(row)
  );

  return revokeAudited(deps, ending, row => ({
    personId: row.person_id ?? row.owner_id,
    reason: String(endOf(row)),
  }));
};

/**
 * Revokes the live `node` tokens that stand for a node, as the last step of
 * the transaction that removes it: those scoped to it when they were made, or
 * bound to it by their first join.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {string} nodeId - The node
 * @returns {Promise<number>} How many tokens were revoked
 */
export const revokeNodeTokens = async (deps, nodeId) => {
  const rows = await deps.store.all(
    `SELECT id, label, role FROM api_tokens
      WHERE revoked = 0 AND role = 'node'
        AND (expires_at IS NULL OR expires_at > ?)
        AND (scope = ? OR id IN (SELECT key FROM kv WHERE namespace = ? AND value = ?))`,
    [deps.clock.now(), `node:${nodeId}`, TOKEN_BINDINGS, JSON.stringify(nodeId)]
  );

  return revokeAudited(deps, rows, () => ({
    nodeId,
    reason: 'its node was removed',
  }));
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
const endWith = (row, { gone, owner }) => {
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
 * Revokes the tokens of a person, inside the transaction that removes them
 * or takes their owner role, after `lockPeople`.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {string} personId - The person
 * @param {{ gone?: boolean }} [person] - Whether they are removed
 * @returns {Promise<number>} How many tokens were revoked
 */
export const revokeOwnedBy = (deps, personId, { gone = false } = {}) =>
  revokeOwned(deps, row =>
    (row.person_id ?? row.owner_id) === personId
      ? endWith(row, { gone, owner: false })
      : null
  );

/**
 * Revokes the tokens of people who are gone or no longer owners. It ends what
 * `revokeOwnedBy` could not: tokens left from before it existed, and those of
 * people an older cluster member changed.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @returns {Promise<number>} How many tokens were revoked
 */
const revokeOrphans = deps =>
  deps.tx.run(async () => {
    await lockPeople(deps);

    const rows = await deps.store.all('SELECT id, roles FROM people');
    const people = new Map(
      rows.map(row => [row.id, fromJson(row.roles, []).includes('owner')])
    );

    return revokeOwned(deps, row => {
      const id = row.person_id ?? personPrincipal(row.owner_id);

      return id
        ? endWith(row, {
            gone: !people.has(id),
            owner: people.get(id) === true,
          })
        : null;
    });
  });

/**
 * Deletes revoked and long-expired tokens, and the node bindings, platforms,
 * join codes and SSH connections of tokens that are gone.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns {Promise<number>} How many tokens were deleted
 */
const prune = ({ store, tx, clock }) =>
  tx.run(async () => {
    const result = await store.run(
      'DELETE FROM api_tokens WHERE revoked = 1 OR (expires_at IS NOT NULL AND expires_at < ?)',
      [clock.now() - TOKEN_RETENTION_MS]
    );

    await store.run(
      'DELETE FROM kv WHERE namespace IN (?, ?, ?, ?) AND key NOT IN (SELECT id FROM api_tokens)',
      [TOKEN_BINDINGS, TOKEN_PLATFORMS, JOIN_CODES, FORWARDS]
    );

    return result.changes;
  });

/**
 * Bearer tokens look like `vsp_<id>_<secret>`: the id selects the row, the
 * secret is compared by SHA-256 digest in constant time. Only the digest is
 * stored; the token is shown once at creation.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns {BoundOperations<{ create: typeof create,createOAuth:typeof createOAuth, createFor: typeof
 * createFor, verify: typeof verify, lookup: typeof lookup, peopleBehind: typeof
 * peopleBehind, list: typeof list, get: typeof get, revoke: typeof revoke,
 * revokeScope: typeof revokeScope, revokeOrphans: typeof revokeOrphans, prune:
 * typeof prune }>} The token operations bound to these dependencies.
 */
export const createTokensService = deps =>
  bindOperations(deps, {
    create,
    createOAuth,
    createFor,
    verify,
    lookup,
    peopleBehind,
    list,
    get,
    revoke,
    revokeScope,
    revokeOrphans,
    prune,
  });
