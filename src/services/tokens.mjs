import { hash, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import {
  KV as OAUTH_KV,
  OAUTH_SCOPE_PREFIX,
} from '#api/auth/oauth/constants.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { forbidden, notFound } from '#core/errors.mjs';
import { newId, randomToken } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromFlag, fromJson, num } from '#store/columns.mjs';

import { personPrincipal, record } from './audit.mjs';
import {
  LAST_USED_RESOLUTION_MS,
  TOKEN_BINDINGS,
  TOKEN_PLATFORMS,
  TOKEN_PREFIX,
  TOKEN_RETENTION_MS,
  TOKEN_ROLES,
  TOKEN_SECRET_BYTES,
} from './constants.mjs';
import { lockPeople } from './people-checks.mjs';

/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   ApiToken,
 *   ServiceDeps,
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
 * The digest a token's secret is stored and compared as.
 *
 * @param {string} secret - The secret part of a token
 * @returns {string} Its SHA-256, hex
 */
const hashSecret = secret => hash('sha256', secret, 'hex');

/**
 * Maps an `api_tokens` row.
 *
 * @param {Row} row - The row
 * @returns {ApiToken} The token, without its digest
 */
const toToken = row => ({
  id: row.id,
  label: row.label,
  role: row.role,
  scope: row.scope ?? null,
  createdAt: Number(row.created_at),
  lastUsedAt: num(row.last_used_at),
  expiresAt: num(row.expires_at),
  revoked: fromFlag(row.revoked),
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
const create = async (deps, input) => {
  const { store, tx, clock } = deps;
  const data = parseInput(createSchema, input, 'token');
  const id = newId(ID_PREFIX.token);
  const secret = randomToken(TOKEN_SECRET_BYTES);
  const now = clock.now();
  const expiresAt = data.ttl ? now + data.ttl : null;
  const personId = data.scope?.startsWith(OAUTH_SCOPE_PREFIX)
    ? null
    : personPrincipal(data.ownerId);

  await tx.run(async () => {
    if (personId) {
      await assertMayOwn(deps, personId);
    }

    await store.run(
      `INSERT INTO api_tokens (id, label, role, token_hash, scope, created_at, expires_at, owner_id, revoked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        id,
        data.label,
        data.role,
        hashSecret(secret),
        data.scope ?? null,
        now,
        expiresAt,
        data.ownerId ?? null,
      ]
    );
  });

  return {
    id,
    token: `${TOKEN_PREFIX}_${id}_${secret}`,
    role: data.role,
    label: data.label,
    expiresAt,
  };
};

/**
 * Checks a bearer token, comparing digests in constant time (also for
 * unknown ids), and notes its use.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} token - The bearer token
 * @returns {Promise<{ id: string, role: TokenRole, label: string,
 * ownerId?:string, scope: string | null } | null>} The token's identity, or null when it is
 * malformed, unknown, revoked or expired
 */
const verify = async ({ store, clock }, token) => {
  const [, id, secret] = TOKEN_FORMAT.exec(token) ?? [];

  if (!id || !secret) {
    return null;
  }

  const row = await store.get('SELECT * FROM api_tokens WHERE id = ?', [id]);
  const expected = Buffer.from(row?.token_hash ?? hashSecret('missing'), 'hex');
  const equal = timingSafeEqual(
    expected,
    Buffer.from(hashSecret(secret), 'hex')
  );

  if (!row || !equal || fromFlag(row.revoked)) {
    return null;
  }

  const now = clock.now();
  const expiresAt = num(row.expires_at);

  if (expiresAt !== null && expiresAt <= now) {
    return null;
  }

  if (
    row.last_used_at === null ||
    now - Number(row.last_used_at) >= LAST_USED_RESOLUTION_MS
  ) {
    await store.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', [
      now,
      id,
    ]);
  }

  return {
    id,
    ...(row.owner_id ? { ownerId: row.owner_id } : {}),
    role: row.role,
    label: row.label,
    scope: row.scope ?? null,
  };
};

/**
 * Who a listed token was made by. Tokens from before that was recorded, and
 * those made with one of them, name nobody.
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
 * @param {{ includeRevoked?: boolean }} [query] - Whether to list revoked
 * tokens too
 * @returns {Promise<ApiToken[]>} The tokens
 */
const list = async ({ store }, query = {}) => {
  const rows = await store.all(
    `SELECT t.id, t.label, t.role, t.scope, t.created_at, t.last_used_at,
            t.expires_at, t.revoked, t.owner_id, p.name AS owner_name,
            j.id AS job_id, j.title AS job_title, j.state AS job_state
       FROM api_tokens t
       LEFT JOIN people p ON p.id = t.owner_id
       LEFT JOIN jobs j ON j.id = substr(t.scope, 5) AND t.scope = 'job:' || j.id
       ${query.includeRevoked ? '' : 'WHERE t.revoked = 0'}
       ORDER BY t.created_at DESC`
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

/**
 * Marks a token revoked; verification refuses it from then on.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The token id
 * @returns {Promise<void>}
 */
const revoke = async ({ store, events }, id) => {
  const result = await store.run(
    'UPDATE api_tokens SET revoked = 1 WHERE id = ?',
    [id]
  );

  if (result.changes === 0) {
    throw notFound(`token ${id} not found`);
  }
  events.revoke(`token:${id}`);
};

/**
 * Revokes every token with a scope, such as a finished job's agent token.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} scope - The scope
 * @returns {Promise<number>} How many tokens were revoked
 */
const revokeScope = async ({ store, events }, scope) => {
  const result = await store.run(
    'UPDATE api_tokens SET revoked = 1 WHERE scope = ? AND revoked = 0',
    [scope]
  );

  events.revoke(`scope:${scope}`);
  return result.changes;
};

/**
 * The access tokens MCP clients hold through a grant. These follow whoever
 * approved the grant by its own rules (`followApprover`). The grant names its
 * token, which a scope anyone could once pick does not prove.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Set<string>>} The token ids
 */
const grantedTokens = async ({ store }) => {
  const rows = await store.all('SELECT value FROM kv WHERE namespace = ?', [
    OAUTH_KV.refresh,
  ]);

  return new Set(rows.map(row => fromJson(row.value, {}).accessTokenId));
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
 * Revokes and audits the live tokens of some owners, inside a transaction.
 * Call it last there: on postgres an audit row locks the audit counter until
 * commit, and other transactions take that lock after those on jobs.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {(ownerId: string) => boolean} isGone - Whether an owner's tokens end
 * @returns {Promise<number>} How many tokens were revoked
 */
const revokeOwned = async (deps, isGone) => {
  const { store, tx, clock, events } = deps;
  const rows = await store.all(
    `SELECT t.id, t.label, t.role, t.scope, t.owner_id, t.last_used_at,
            b.value AS bound_node
       FROM api_tokens t
       LEFT JOIN kv b ON b.namespace = ? AND b.key = t.id
      WHERE t.revoked = 0 AND t.owner_id IS NOT NULL
        AND (t.expires_at IS NULL OR t.expires_at > ?)`,
    [TOKEN_BINDINGS, clock.now()]
  );
  const granted = await grantedTokens(deps);
  const ending = rows.filter(
    row => isGone(row.owner_id) && !granted.has(row.id) && !isJoined(row)
  );

  // One by one: a list of ids could pass sqlite's limit of bound values.
  for (const row of ending) {
    await store.run('UPDATE api_tokens SET revoked = 1 WHERE id = ?', [row.id]);
  }

  for (const row of ending) {
    await record(deps, {
      actor: 'vespiary',
      via: 'daemon',
      action: 'token.revoke',
      target: row.id,
      data: {
        label: row.label,
        role: row.role,
        personId: row.owner_id,
        reason: 'the person who made it is no longer an owner',
      },
    });
    tx.onCommit(() => events.revoke(`token:${row.id}`));
  }

  return ending.length;
};

/**
 * Revokes the tokens a person made, inside the transaction that removes them
 * or takes their owner role, after `lockPeople`: only owners may make tokens,
 * so none may outlast that role.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {string} personId - The person
 * @returns {Promise<number>} How many tokens were revoked
 */
export const revokeOwnedBy = (deps, personId) =>
  revokeOwned(deps, ownerId => ownerId === personId);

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

    const people = await deps.store.all('SELECT id, roles FROM people');
    const owners = new Set(
      people
        .filter(row => fromJson(row.roles, []).includes('owner'))
        .map(row => row.id)
    );

    return revokeOwned(
      deps,
      ownerId => personPrincipal(ownerId) !== null && !owners.has(ownerId)
    );
  });

/**
 * Deletes revoked and long-expired tokens, and the node bindings and
 * platforms of tokens that are gone.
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
      'DELETE FROM kv WHERE namespace IN (?, ?) AND key NOT IN (SELECT id FROM api_tokens)',
      [TOKEN_BINDINGS, TOKEN_PLATFORMS]
    );

    return result.changes;
  });

/**
 * Bearer tokens look like `vsp_<id>_<secret>`: the id selects the row, the
 * secret is compared by SHA-256 digest in constant time. Only the digest is
 * stored; the token is shown once at creation.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns {BoundOperations<{ create: typeof create, verify: typeof verify,
 * list: typeof list, get: typeof get, revoke: typeof revoke, revokeScope:
 * typeof revokeScope, revokeOrphans: typeof revokeOrphans, prune: typeof prune
 * }>} The token operations bound to these dependencies.
 */
export const createTokensService = deps =>
  bindOperations(deps, {
    create,
    verify,
    list,
    get,
    revoke,
    revokeScope,
    revokeOrphans,
    prune,
  });
