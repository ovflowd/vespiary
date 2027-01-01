import { hash } from 'node:crypto';

import { z } from 'zod';

import { KV, OAUTH_SCOPE_PREFIX } from '#api/auth/oauth/constants.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { forbidden, notFound } from '#core/errors.mjs';
import { newId, randomToken } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import {
  PERSON_TOKEN_TTL_MS,
  TOKEN_PERMISSIONS,
  TOKEN_PREFIX,
  TOKEN_SECRET_BYTES,
} from './constants.mjs';
import { setValue } from './kv.mjs';
import { lockPeople } from './people-checks.mjs';
import { personById } from './people-read.mjs';
import { heldPermissions } from './permissions.mjs';

/** @import { SignIn } from '#api/auth/oauth/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   Person,
 *   ServiceDeps,
 *   TokenPermission,
 *   TokenRole,
 * } from './types.d.ts'
 */

/**
 * What the digest of a person's token starts with. Versions before these
 * tokens know nothing of it, so they refuse one instead of taking it for a
 * token that reads everything.
 */
const PERSON_DIGEST = 'person-token:';

/**
 * What a person calls their token. It stands beside Vespiary's own words in
 * the audit log and in what the orchestrator reads, so it must not look like
 * another line of them.
 */
export const tokenLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{C}\p{Zl}\p{Zp}]*$/u, 'on one line, no invisible characters');

const createForSchema = z.strictObject({
  personId: z.string().min(1).max(100),
  label: tokenLabelSchema,
  permissions: z.array(z.enum(TOKEN_PERMISSIONS)).max(TOKEN_PERMISSIONS.length),
  ttl: z.number().int().min(1000).nullable().default(PERSON_TOKEN_TTL_MS),
});

/**
 * The digest a token's secret is stored and compared as.
 *
 * @param {string} secret - The secret part of a token
 * @param {boolean} [personal] - Whether the token is a person's
 * @returns {string} Its SHA-256, hex
 */
export const digestOf = (secret, personal = false) =>
  hash('sha256', personal ? `${PERSON_DIGEST}${secret}` : secret, 'hex');

/**
 * Stores a new token, inside the caller's transaction.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {{ label: string, role: TokenRole, ttl?: number | null, scope?: string | null, ownerId?: string | null, personId?: string, permissions?: readonly TokenPermission[], signIn?: SignIn }}
 * token - What it is for, how long it lives (null: for good), who made it or
 * whose it is, and the sign-in of an MCP client it came from
 * @returns {Promise<{ id: string, token: string, label: string, expiresAt: number | null }>}
 * The token, which nobody can read again, and when it ends
 */
export const insertToken = async (deps, token) => {
  const { store, clock, tx } = deps;
  const { label, role, ttl, scope, ownerId, personId, permissions, signIn } =
    token;
  const id = newId(ID_PREFIX.token);
  const secret = randomToken(TOKEN_SECRET_BYTES);
  const now = clock.now();
  const expiresAt = ttl ? now + ttl : null;

  await store.run(
    `INSERT INTO api_tokens (id, label, role, token_hash, scope, created_at, expires_at, owner_id, person_id, permissions, revoked)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [
      id,
      label,
      role,
      digestOf(secret, personId !== undefined),
      scope ?? null,
      now,
      expiresAt,
      ownerId ?? null,
      personId ?? null,
      permissions ? toJson(permissions) : null,
    ]
  );

  if (signIn) {
    await setValue(deps, { namespace: KV.access, key: id, value: signIn });
  }

  await tx.changed('token');
  return { id, token: `${TOKEN_PREFIX}_${id}_${secret}`, label, expiresAt };
};

/**
 * The list a person's token is stored with.
 *
 * @param {Person} person - The person
 * @param {readonly TokenPermission[]} wanted - The permissions asked for
 * @returns {TokenPermission[]} Them, each once, or `owner` alone
 * @throws {VespiaryError} `E_FORBIDDEN` for one the person does not have
 */
export const permissionsFor = (person, wanted) => {
  const owner = person.roles.includes('owner');
  const actions = heldPermissions(person);
  const missing = wanted.filter(permission =>
    permission === 'owner' ? !owner : !actions.includes(permission)
  );

  if (missing.length > 0) {
    throw forbidden(
      `${person.name} does not have: ${missing.join(', ')}. A token can't do more than its person`
    );
  }

  return wanted.includes('owner')
    ? ['owner']
    : TOKEN_PERMISSIONS.filter(
        action => action !== 'owner' && wanted.includes(action)
      );
};

/**
 * Creates a token that acts as a person, with some of what they may do. The
 * list is written out: what they gain later reaches no token of theirs.
 *
 * It is stored without `owner_id`: the sweep of versions before it ends every
 * token whose owner is no owner of Vespiary.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {z.input<typeof createForSchema>} input - Whose it is, what it is
 * for, what it may do, and how long it lives, in ms (null: for good)
 * @returns {Promise<{ id: string, token: string, label: string, expiresAt: number | null, permissions: TokenPermission[], person: Pick<Person, 'id' | 'name'> }>}
 * The token, which nobody can read again
 */
export const createFor = (deps, input) => {
  const { personId, ...data } = parseInput(createForSchema, input, 'token');

  return deps.tx.run(async () => {
    await lockPeople(deps);

    const person = await personById(deps, personId);

    if (!person) {
      throw notFound(`person ${personId} not found`);
    }

    const permissions = permissionsFor(person, data.permissions);
    const created = await insertToken(deps, {
      ...data,
      personId,
      permissions,
      // What a version before these tokens lists it as.
      role: 'observer',
    });

    return {
      ...created,
      permissions,
      person: { id: person.id, name: person.name },
    };
  });
};

/**
 * What a token may do of everything a person may at this moment. Their
 * projects stay as they are: the list limits what is done with the token, not
 * what may be read. Roles would say more than the list, so none is left.
 * Deciding approvals includes landings, for whoever may approve those.
 *
 * @template {Pick<Person, 'roles' | 'permissions' | 'groups'>} T
 * @param {T} person - The person
 * @param {readonly TokenPermission[]} permissions - The token's list
 * @returns {T} The person with that much of their rights
 */
export const limitTo = (person, permissions) => {
  if (permissions.includes('owner')) {
    return person;
  }

  const own = person.permissions;
  const listed = permissions.includes('approve')
    ? [...permissions, 'land']
    : permissions;

  return {
    ...person,
    roles: [],
    permissions: own && {
      ...own,
      actions: own.actions.filter(action => permissions.includes(action)),
    },
    groups: person.groups.map(group => ({
      ...group,
      permissions: group.permissions.filter(action =>
        listed.some(permission => permission === action)
      ),
    })),
  };
};

/**
 * Whom a token acts as.
 *
 * @param {Pick<ServiceDeps, 'store'>} deps - The store
 * @param {Row} row - Its row
 * @returns {Promise<{ person?: Person, permissions?: TokenPermission[] } | null>}
 * The person and its list; nobody for a token with a role of its own; null
 * once its person is gone, or no longer an owner while it can do everything
 * one can
 */
export const holderOf = async (deps, row) => {
  if (!row.person_id) {
    return {};
  }

  const person = await personById(deps, row.person_id);
  /** @type {TokenPermission[]} */
  const permissions = fromJson(row.permissions, []);

  return !person ||
    (permissions.includes('owner') && !person.roles.includes('owner'))
    ? null
    : { person, permissions };
};

/**
 * Issue a personal access token for a previously checked OAuth grant.
 * The list survives refresh. holderOf applies the person's current rights.
 * @param {ServiceDeps} deps - Store and clock
 * @param {{label:string,clientId:string,ttl:number,personId:string,permissions:TokenPermission[],signIn?:SignIn}} grant - Consented access
 * @returns {ReturnType<typeof insertToken>} Access token
 */
export const createOAuth = (deps, { clientId, ...grant }) =>
  deps.tx.run(() =>
    insertToken(deps, {
      ...grant,
      role: 'observer',
      scope: OAUTH_SCOPE_PREFIX + clientId,
    })
  );
