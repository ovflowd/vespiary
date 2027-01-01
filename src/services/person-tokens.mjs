import { hash } from 'node:crypto';

import { z } from 'zod';

import {
  BOX_IDS,
  boxWords,
  closeOver,
  holdsBox,
  isBox,
  lend,
  unmetNeeds,
} from '#access/catalogue.mjs';
import { KV, OAUTH_SCOPE_PREFIX } from '#api/auth/oauth/constants.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { forbidden, invalid, notFound } from '#core/errors.mjs';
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

/**
 * What the digest of a narrowed token starts with, around the one it would
 * otherwise have. Versions before switches would take one for a token that
 * reads all its person reads, so they must not know its digest. No secret can
 * spell it: `TOKEN_FORMAT` takes no `:`.
 */
const NARROWED_DIGEST = 'person-token-2:';

/** The switches a narrowed token is given, or `owner` for the one switch. */
export const accessSchema = z
  .array(z.enum(['owner', ...BOX_IDS]))
  .min(1, 'turn on at least one switch')
  .max(BOX_IDS.length + 1);

const createForSchema = z
  .strictObject({
    personId: z.string().min(1).max(100),
    label: tokenLabelSchema,
    permissions: z
      .array(z.enum(TOKEN_PERMISSIONS))
      .max(TOKEN_PERMISSIONS.length)
      .optional(),
    access: accessSchema.optional(),
    ttl: z.number().int().min(1000).nullable().default(PERSON_TOKEN_TTL_MS),
  })
  .refine(
    ({ permissions, access }) =>
      (permissions === undefined) !== (access === undefined),
    { path: ['access'], message: 'give either access or permissions' }
  );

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
 * The digest of a narrowed token. It takes no secret, so a stored digest can
 * be wrapped when its token gets switches; only then, as a wrapped one cannot
 * be unwrapped.
 *
 * @param {string} digest - What the token would otherwise be stored as
 * @returns {string} What it is stored as, hex
 */
export const narrowedDigest = digest =>
  hash('sha256', `${NARROWED_DIGEST}${digest}`, 'hex');

/**
 * @param {Row | undefined} row - A token's row
 * @returns {string[] | undefined} Its switches, without those this version does
 * not know, which open nothing; undefined for a token that is not narrowed
 */
export const accessOf = row => {
  if (row?.areas === null || row?.areas === undefined) {
    return undefined;
  }

  const boxes = fromJson(row.areas, []);

  return Array.isArray(boxes) ? boxes.filter(isBox) : [];
};

/**
 * Stores a new token, inside the caller's transaction.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {{ label: string, role: TokenRole, ttl?: number | null, scope?: string | null, ownerId?: string | null, personId?: string, permissions?: readonly TokenPermission[], access?: readonly string[], signIn?: SignIn }}
 * token - What it is for, how long it lives (null: for good), who made it or
 * whose it is, the switches of a narrowed one, and the sign-in of an MCP client
 * it came from
 * @returns {Promise<{ id: string, token: string, label: string, expiresAt: number | null }>}
 * The token, which nobody can read again, and when it ends
 */
export const insertToken = async (deps, token) => {
  const { store, clock, tx } = deps;
  const { label, role, ttl, scope, ownerId, personId, permissions, ...rest } =
    token;
  const { access, signIn } = rest;
  const id = newId(ID_PREFIX.token);
  const secret = randomToken(TOKEN_SECRET_BYTES);
  const now = clock.now();
  const expiresAt = ttl ? now + ttl : null;

  const digest = digestOf(secret, personId !== undefined);
  // Named only for a narrowed token: any other is written as it always was.
  const switches = access ? [toJson(access)] : [];

  await store.run(
    `INSERT INTO api_tokens (id, label, role, token_hash, scope, created_at, expires_at, owner_id, person_id, permissions, revoked${access ? ', areas' : ''})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0${access ? ', ?' : ''})`,
    [
      id,
      label,
      role,
      access ? narrowedDigest(digest) : digest,
      scope ?? null,
      now,
      expiresAt,
      ownerId ?? null,
      personId ?? null,
      permissions ? toJson(permissions) : null,
      ...switches,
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
 * What a narrowed token is stored with.
 *
 * @param {Person} person - The person
 * @param {readonly string[]} wanted - The switches asked for
 * @returns {{ permissions: TokenPermission[], access: string[] }} Them, with
 * what comes with them; for the owner's switch the list says so alone
 * @throws {VespiaryError} `E_FORBIDDEN` for one the person does not hold,
 * `E_INVALID` for one without another it needs
 */
export const accessFor = (person, wanted) => {
  if (wanted.includes('owner')) {
    return { permissions: permissionsFor(person, ['owner']), access: [] };
  }

  const access = closeOver(wanted);
  const missing = access.filter(box => !holdsBox(person, box));

  if (missing.length > 0) {
    throw forbidden(
      `${person.name} does not have: ${boxWords(missing)}. A token can't do more than its person`
    );
  }

  const [unmet] = unmetNeeds(access);

  if (unmet) {
    throw invalid(
      `${boxWords([unmet.box])} also needs ${boxWords(unmet.needs)}`
    );
  }

  return { permissions: [], access };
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
 * for, what it may do (a list, or switches), and how long it lives, in ms
 * (null: for good)
 * @returns {Promise<{ id: string, token: string, label: string, expiresAt: number | null, permissions: TokenPermission[], access?: string[], person: Pick<Person, 'id' | 'name'> }>}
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

    const granted = data.access
      ? accessFor(person, data.access)
      : { permissions: permissionsFor(person, data.permissions ?? []) };
    const created = await insertToken(deps, {
      label: data.label,
      ttl: data.ttl,
      personId,
      ...granted,
      // What a version before these tokens lists it as.
      role: 'observer',
    });

    return {
      ...created,
      ...granted,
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
 * What a narrowed token may do of everything its person may, where some of its
 * switches count: the permissions they lend, membership by membership.
 *
 * @template {Pick<Person, 'roles' | 'permissions' | 'groups'>} T
 * @param {T} person - The person
 * @param {readonly string[]} boxes - The switches that count
 * @returns {T} The person with that much of their rights
 */
export const lendTo = (person, boxes) => {
  const { permissions, server } = lend(boxes);
  const lent = new Set(permissions);
  const own = person.permissions;

  return {
    ...person,
    roles: [],
    permissions: own && {
      ...own,
      actions: own.actions.filter(action => lent.has(action)),
    },
    groups: person.groups.map(group => ({
      ...group,
      permissions: group.permissions.filter(action => lent.has(action)),
      ...(!server && { server: false }),
    })),
  };
};

/**
 * The rights a token acts with where its rights are looked up again later: its
 * list, or, for a narrowed one, what its switches lend of those that counted on
 * the route or tool it came through.
 *
 * @template {Pick<Person, 'roles' | 'permissions' | 'groups'>} T
 * @param {T} person - Its person now
 * @param {{ permissions?: readonly TokenPermission[], access?: readonly string[] }}
 * token - The token now
 * @param {readonly string[]} [counted] - The switches that counted there; none
 * lends a narrowed token nothing
 * @returns {T} The person with that much of their rights
 */
export const actingAs = (person, { permissions = [], access }, counted = []) =>
  access && !permissions.includes('owner')
    ? lendTo(
        person,
        access.filter(box => counted.includes(box))
      )
    : limitTo(person, permissions);

/**
 * Whom a token acts as.
 *
 * @param {Pick<ServiceDeps, 'store'>} deps - The store
 * @param {Row} row - Its row
 * @returns {Promise<{ person?: Person, permissions?: TokenPermission[], access?: string[] } | null>}
 * The person, its list and its switches; nobody for a token with a role of its
 * own; null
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

  const access = accessOf(row);

  return !person ||
    (permissions.includes('owner') && !person.roles.includes('owner'))
    ? null
    : { person, permissions, ...(access && { access }) };
};

/**
 * Issue a personal access token for a previously checked OAuth grant.
 * The list survives refresh. holderOf applies the person's current rights.
 * @param {ServiceDeps} deps - Store and clock
 * @param {{label:string,clientId:string,ttl:number,personId:string,permissions:TokenPermission[],access?:string[],signIn?:SignIn}} grant - Consented access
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
