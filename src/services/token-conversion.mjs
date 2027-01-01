import { z } from 'zod';

import { boxesShownFor, boxWords } from '#access/catalogue.mjs';
import { FILES_QUEUE_NS } from '#cluster/files/constants.mjs';
import { conflict, forbidden, invalid, notFound } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromJson, num, toJson } from '#store/columns.mjs';

import { personPrincipal, record } from './audit.mjs';
import {
  JOIN_CODES,
  PERSON_TOKEN_TTL_MS,
  TOKEN_BINDINGS,
  TOKEN_PERMISSIONS,
} from './constants.mjs';
import { getValue } from './kv.mjs';
import { lockPeople } from './people-checks.mjs';
import { personById } from './people-read.mjs';
import {
  accessFor,
  accessSchema,
  narrowedDigest,
  permissionsFor,
} from './person-tokens.mjs';
import { convertibleTo } from './token-convertible.mjs';
import { revokeAudited } from './tokens.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { BoundOperations, Person, ServiceDeps, TokenPermission } from './types.d.ts' */

const convertSchema = z.strictObject({
  id: z.string().min(1).max(100),
  personId: z.string().min(1).max(100),
  permissions: z
    .array(z.enum(TOKEN_PERMISSIONS))
    .max(TOKEN_PERMISSIONS.length)
    .optional(),
  access: accessSchema.optional(),
  ttl: z.number().int().min(1000).nullable().default(PERSON_TOKEN_TTL_MS),
  inPerson: z.boolean().default(false),
});

/**
 * The token to convert, as long as it may be.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - The token
 * @returns {Promise<{ row: Row, ceiling: TokenPermission[] }>} Its row, and
 * what it may become at most
 */
const convertible = async (deps, id) => {
  const row = await deps.store.get('SELECT * FROM api_tokens WHERE id = ?', [
    id,
  ]);

  if (!row) {
    throw notFound(`token ${id} not found`);
  }

  const ceiling = convertibleTo(row, deps.clock.now());
  // A machine that joined with it holds it, whatever its role says.
  const node = await getValue(deps, TOKEN_BINDINGS, id);

  if (!ceiling || node) {
    throw conflict(
      'only an old token that was made by hand with the role observer, operator or admin, no longer works and is neither revoked nor expired can be converted'
    );
  }

  return { row, ceiling };
};

/**
 * Refuses to give a token to anybody but the person who made it: they hold its
 * value, and as somebody else's it could answer what they ask for.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Row} row - The token
 * @param {string} personId - Whose it is to be
 * @returns {Promise<void>}
 */
const assertNotAnothers = async (deps, row, personId) => {
  const maker = personPrincipal(row.owner_id);

  if (!maker || maker === personId) {
    return;
  }

  const made = await personById(deps, maker);

  throw forbidden(
    `${made?.name ?? 'somebody else'} made this token and has its value, so it can only become theirs`
  );
};

/**
 * The switches a converted token gets, no more than its role's list shows.
 *
 * @param {Person} person - Whose it is to be
 * @param {readonly string[]} wanted - The switches chosen
 * @param {{ row: Row, ceiling: TokenPermission[] }} old - The token
 * @returns {{ permissions: TokenPermission[], access: string[] }} What it is
 * stored with
 */
const switchedTo = (person, wanted, { row, ceiling }) => {
  const next = accessFor(person, wanted);

  if (ceiling.includes('owner')) {
    return next;
  }

  const most = boxesShownFor(person, ceiling);
  const more = next.access.filter(box => !most.includes(box));

  if (next.permissions.includes('owner') || more.length > 0) {
    throw forbidden(
      `a token with the role ${row.role} can't get: ${boxWords(more) || 'owner'}`
    );
  }

  return next;
};

/**
 * The list or switches a converted token gets: what was chosen, else all its
 * role had.
 *
 * @param {ServiceDeps} deps - The store
 * @param {z.output<typeof convertSchema>} data - Whose it is to be, and with
 * what
 * @param {{ row: Row, ceiling: TokenPermission[] }} old - The token
 * @returns {Promise<{ permissions: TokenPermission[], access?: string[],
 * person: { id: string, name: string } }>} The list or switches and the person
 */
const grantedTo = async (deps, data, { row, ceiling }) => {
  const person = await personById(deps, data.personId);

  if (!person) {
    throw notFound(`person ${data.personId} not found`);
  }

  // They may have lost the role since the request was let in.
  if (data.inPerson && !person.roles.includes('owner')) {
    throw forbidden('only an owner can convert a token');
  }

  await assertNotAnothers(deps, row, person.id);

  if (data.access) {
    if (data.permissions) {
      throw invalid('give access or permissions, not both');
    }

    return {
      ...switchedTo(person, data.access, { row, ceiling }),
      person: { id: person.id, name: person.name },
    };
  }

  const wanted = data.permissions ?? ceiling;
  const more = ceiling.includes('owner')
    ? []
    : wanted.filter(permission => !ceiling.includes(permission));

  if (more.length > 0) {
    throw forbidden(
      `a token with the role ${row.role} can't get: ${more.join(', ')}`
    );
  }

  return {
    permissions: permissionsFor(person, wanted),
    person: { id: person.id, name: person.name },
  };
};

/**
 * Deletes the file drops a token queued that still wait for their node, so
 * that none of them is sent now that it works again. Their bytes go with the
 * next clean-up of the queue.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - The token
 * @returns {Promise<number>} How many there were
 */
const dropQueued = async (deps, id) => {
  const rows = await deps.store.all(
    'SELECT key, value FROM kv WHERE namespace = ?',
    [FILES_QUEUE_NS]
  );
  const queued = rows
    .map(row => ({ key: row.key, entry: fromJson(row.value, {}) }))
    .filter(({ entry }) => entry.by?.tokenId === id);

  for (const { key, entry } of queued) {
    await deps.store.run('DELETE FROM kv WHERE namespace = ? AND key = ?', [
      FILES_QUEUE_NS,
      key,
    ]);
    await record(deps, {
      actor: 'vespiary',
      via: 'daemon',
      action: 'node.files.put',
      target: entry.node,
      data: {
        queued: entry.id,
        root: entry.root,
        name: entry.name,
        error: 'The token that asked for it was converted',
      },
    });
  }

  return queued.length;
};

/**
 * The join codes made with a token that no machine used yet, each with the
 * tokens it was swapped for. The token works again after this, and they must
 * not.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The token
 * @returns {Promise<Row[]>} Their tokens' ids, labels and roles
 */
const joinCodesOf = async (deps, id) => {
  const rows = await deps.store.all(
    `SELECT t.id, t.label, t.role, k.value AS join_code FROM api_tokens t
       JOIN kv k ON k.namespace = ? AND k.key = t.id
      WHERE t.revoked = 0`,
    [JOIN_CODES]
  );

  return rows.filter(row => fromJson(row.join_code, {}).madeWith === id);
};

/**
 * When a converted token ends: when asked, and never later than before.
 *
 * @param {Row} row - The old token
 * @param {number | null} end - When it is asked to end, null for never
 * @returns {number | null} The earlier of the two
 */
const endOf = (row, end) => {
  const before = num(row.expires_at);

  if (before === null || end === null) {
    return before ?? end;
  }

  return Math.min(before, end);
};

/**
 * Turns an old role token into a person's, inside one transaction: it keeps
 * its secret, gets a list and an end, and what it left waiting ends.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {z.input<typeof convertSchema>} input - The token, whose it is to
 * be, its list (unless given, all its role had), how long it lives in ms
 * (null: as long as before) and whether that person converts it themselves
 * @returns {Promise<{ id: string, label: string, role: string, permissions:
 * TokenPermission[], access?: string[], person: { id: string, name: string },
 * expiresAt: number | null, joinCodes: number, drops: number }>} What it is now, its old role, and
 * how much of what waited ended
 */
export const convert = (deps, input) => {
  const data = parseInput(convertSchema, input, 'token');

  return deps.tx.run(async () => {
    await lockPeople(deps);

    const old = await convertible(deps, data.id);
    const { permissions, access, person } = await grantedTo(deps, data, old);
    const now = deps.clock.now();
    const expiresAt = endOf(old.row, data.ttl === null ? null : now + data.ttl);
    const codes = await joinCodesOf(deps, data.id);

    // No owner: versions before this end tokens whose owner is none, and
    // the list of a person's own tokens would show it to its maker.
    await deps.store.run(
      `UPDATE api_tokens SET retired = 0, person_id = ?, permissions = ?,
         owner_id = NULL, role = 'observer',
         scope = NULL, expires_at = ?, plain_digest = 1, converted_at = ?,
         areas = ?, token_hash = ?
       WHERE id = ?`,
      [
        person.id,
        toJson(permissions),
        expiresAt,
        now,
        access ? toJson(access) : null,
        // The stored digest is wrapped: its secret is not known here.
        access ? narrowedDigest(old.row.token_hash) : old.row.token_hash,
        data.id,
      ]
    );

    const drops = await dropQueued(deps, data.id);
    await deps.tx.changed('token');
    const joinCodes = await revokeAudited(deps, codes, () => ({
      reason: 'the token it was made with was converted',
    }));

    return {
      id: data.id,
      label: String(old.row.label),
      role: String(old.row.role),
      permissions,
      ...(access && { access }),
      person,
      expiresAt,
      joinCodes,
      drops,
    };
  });
};

/**
 * Turning old role tokens into people's, which a person does one by one.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @returns {BoundOperations<{ convert: typeof convert }>} The operation bound
 * to these dependencies
 */
export const createTokenConversionService = deps =>
  bindOperations(deps, { convert });
