import { hash, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { notFound } from '#core/errors.mjs';
import { newId, randomToken } from '#core/ids.mjs';

import {
  LAST_USED_RESOLUTION_MS,
  TOKEN_BINDINGS,
  TOKEN_PLATFORMS,
  TOKEN_PREFIX,
  TOKEN_RETENTION_MS,
  TOKEN_ROLES,
  TOKEN_SECRET_BYTES,
} from './constants.mjs';
import { bindOperations, fromFlag, num, parseInput } from './utils.mjs';

/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   ApiToken,
 *   ServiceDeps,
 *   TokenRole,
 *   TokensService,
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
 * Creates a token; the token itself is returned only here.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {z.input<typeof createSchema>} input - Label, role, scope, and the
 * ttl in ms (null: never expires)
 * @returns {Promise<{ id: string, token: string, role: TokenRole,
 * label: string, expiresAt: number | null }>} The token and its metadata
 */
const create = async ({ store, clock }, input) => {
  const data = parseInput(createSchema, input, 'token');
  const id = newId(ID_PREFIX.token);
  const secret = randomToken(TOKEN_SECRET_BYTES);
  const now = clock.now();
  const expiresAt = data.ttl ? now + data.ttl : null;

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
            t.expires_at, t.revoked, j.id AS job_id, j.title AS job_title,
            j.state AS job_state
       FROM api_tokens t
       LEFT JOIN jobs j ON j.id = substr(t.scope, 5) AND t.scope = 'job:' || j.id
       ${query.includeRevoked ? '' : 'WHERE t.revoked = 0'}
       ORDER BY t.created_at DESC`
  );

  return rows.map(toToken);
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
 * @returns The tokens service
 */
export const createTokensService = deps =>
  bindOperations(deps, {
    create,
    verify,
    list,
    get,
    revoke,
    revokeScope,
    prune,
  });
