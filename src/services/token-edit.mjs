import { z } from 'zod';

import { widens } from '#access/reach.mjs';
import { OAUTH_SCOPE_PREFIX } from '#api/auth/oauth/constants.mjs';
import { conflict, forbidden, notFound } from '#core/errors.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromFlag, fromJson, num, toJson } from '#store/columns.mjs';

import { lockPeople } from './people-basics.mjs';
import { personById } from './people-read.mjs';
import {
  accessFor,
  accessOf,
  accessSchema,
  narrowedDigest,
} from './person-tokens.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { ServiceDeps } from './types.d.ts' */

const editSchema = z.strictObject({
  id: z.string().min(1).max(100),
  /** Whose tokens alone may be changed; left out on the server. */
  personId: z.string().min(1).max(100).optional(),
  access: accessSchema,
});

/**
 * Refuses a token whose switches cannot be changed, or not by the caller.
 *
 * @param {Row | undefined} row - Its row
 * @param {{ id: string, personId?: string, now: number }} asked - The token,
 * whose alone may be changed, and the time
 * @returns {Row} The row
 */
const editableRow = (row, { id, personId, now }) => {
  if (!row || fromFlag(row.revoked)) {
    throw notFound(`token ${id} not found`);
  }

  if (!row.person_id) {
    throw conflict(
      "only a person's token has switches: convert an old one first"
    );
  }

  if (personId && row.person_id !== personId) {
    throw forbidden('everybody changes their own tokens');
  }

  if (row.scope?.startsWith(OAUTH_SCOPE_PREFIX)) {
    throw conflict(
      'an MCP client gets its token when it signs in: remove the client, and let it sign in again'
    );
  }

  const expiresAt = num(row.expires_at);

  if (expiresAt !== null && expiresAt <= now) {
    throw conflict('this token has ended: make a new one');
  }

  return row;
};

/**
 * Gives a person's token other switches. It keeps its secret, and what it had
 * open ends. A token from before switches never gets its old digest back.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {{ id: string, personId?: string, access: string[],
 * confirm?: (change: { label: string, widens: boolean, access: string[], permissions: string[] }) => Promise<void> }}
 * input - The token, whose alone may be changed, its switches, and what must
 * agree to the change as it is inside the transaction
 * @returns {Promise<{ id: string, label: string, permissions: string[], access: string[], before: { permissions: string[], access?: string[] }, widened: boolean }>}
 * What it is now and was before
 */
export const edit = (deps, { confirm, ...input }) => {
  const data = parseInput(editSchema, input, 'token');

  return deps.tx.run(async () => {
    await lockPeople(deps);

    const stored = await deps.store.get(
      'SELECT * FROM api_tokens WHERE id = ?',
      [data.id]
    );
    const row = editableRow(stored, { ...data, now: deps.clock.now() });
    const person = await personById(deps, row.person_id);

    if (!person) {
      throw notFound(`token ${data.id} not found`);
    }

    const next = accessFor(person, data.access);
    const before = {
      permissions: fromJson(row.permissions, []),
      access: accessOf(row),
    };
    const widened = widens(person, before, next);

    await confirm?.({ label: String(row.label), widens: widened, ...next });

    // Wrapped once: a second wrap would end the token.
    const { changes } = await deps.store.run(
      'UPDATE api_tokens SET permissions = ?, areas = ?, token_hash = ? WHERE id = ? AND token_hash = ?',
      [
        toJson(next.permissions),
        toJson(next.access),
        before.access ? row.token_hash : narrowedDigest(row.token_hash),
        data.id,
        row.token_hash,
      ]
    );

    // Its first use can replace the digest that was read.
    if (!changes) {
      throw conflict('This token changed meanwhile. Try again.');
    }

    deps.tx.onCommit(() => deps.events.revoke(`token:${data.id}`));
    await deps.tx.changed('token');

    return {
      id: data.id,
      label: String(row.label),
      ...next,
      before,
      widened,
    };
  });
};
