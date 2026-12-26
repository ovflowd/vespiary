import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { toFlag, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { credentialChange, storeCredential } from './account-credentials.mjs';
import { get, getRow } from './account-read.mjs';
import { createSchema, updateSchema } from './account-schemas.mjs';
import { announceUsable } from './account-usable.mjs';
import { record } from './audit.mjs';
import { forgetAccountWindows } from './usage-windows.mjs';

/** @import { input } from 'zod' */
/** @import { SqlValue } from '#store/types.d.ts' */
/** @import { Account, AccountsDeps, Actor, ServiceDeps } from './types.d.ts' */

/**
 * Adds a provider account.
 *
 * @param {AccountsDeps} deps - The store, transactor, clock and secrets
 * service
 * @param {input<typeof createSchema>} input - The account; `secret` is
 * plaintext or an existing `secret:<id>` ref
 * @returns {Promise<Account>} The account
 */
export const create = async (deps, input) => {
  const { store, tx, clock, secretsService } = deps;
  const data = parseInput(createSchema, input, 'account');
  const id = newId(ID_PREFIX.account);

  await tx.run(async () => {
    const existing = await store.get(
      'SELECT id FROM accounts WHERE provider = ? AND label = ?',
      [data.provider, data.label]
    );

    if (existing) {
      throw conflict(`account ${data.provider}/${data.label} already exists`);
    }

    let secretId = null;

    if (data.secret) {
      secretId = await storeCredential(secretsService, data.secret, {
        authKind: data.authKind,
        name: `${data.provider}/${data.label}`,
      });
      announceUsable(deps, id);
    }

    await store.run(
      `INSERT INTO accounts (id, provider, label, auth_kind, secret_id, enabled, weight, limits, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        data.provider,
        data.label,
        data.authKind,
        secretId,
        toFlag(data.enabled),
        data.weight,
        toJson(data.limits),
        clock.now(),
      ]
    );
  });

  return get(deps, id);
};

/**
 * Changes an account; a secret made for it is deleted once nothing uses it.
 *
 * @param {AccountsDeps} deps - The store, transactor and secrets service
 * @param {string} id - The account id
 * @param {input<typeof updateSchema>} patch - The fields to change
 * @param {Actor & {via:string}} [actor] - Authenticated credential editor
 * @returns {Promise<Account>} The updated account
 */
export const update = async (deps, id, patch, actor) => {
  const data = parseInput(updateSchema, patch, 'account update');

  await deps.tx.run(async () => {
    const row = await deps.store.get(
      `SELECT * FROM accounts WHERE id = ?${forUpdate(deps.store)}`,
      [id]
    );
    if (!row) {
      throw notFound(`account ${id} not found`);
    }
    /** @type {[string, SqlValue | undefined][]} */
    const fields = [
      ['label = ?', data.label],
      [
        'enabled = ?',
        data.enabled === undefined ? undefined : toFlag(data.enabled),
      ],
      ['weight = ?', data.weight],
      [
        'limits = ?',
        data.limits === undefined ? undefined : toJson(data.limits),
      ],
    ];
    const changed = /** @type {[string, SqlValue][]} */ (
      fields.filter(([, value]) => value !== undefined)
    );
    const sets = changed.map(([clause]) => clause);
    const params = changed.map(([, value]) => value);

    if (data.secret !== undefined) {
      const credential = await credentialChange(deps, row, data.secret);

      sets.push(...credential.sets);
      params.push(...credential.params);
    }

    if (sets.length > 0) {
      await deps.store.run(
        `UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`,
        [...params, id]
      );
    }

    if (data.secret && actor?.personId) {
      const current = await getRow(deps, id);
      await record(deps, {
        actor: actor.by,
        actorPersonId: actor.personId,
        via: actor.via,
        target: id,
        action: 'account.credential.replace',
        data: { revision: current.credential_revision },
      });
    }
    if (data.secret !== undefined) {
      await forgetAccountWindows(deps, id);
    }

    if (data.secret !== undefined && row.secret_id) {
      await deps.secretsService.release(row.secret_id);
    }
  });

  return get(deps, id);
};

/**
 * Deletes an account, and the secret made for it once nothing uses it.
 *
 * @param {AccountsDeps} deps - The store, transactor and secrets service
 * @param {string} id - The account id
 * @returns {Promise<void>}
 */
export const remove = (deps, id) =>
  deps.tx.run(async () => {
    const removed = await deps.store.get(
      'DELETE FROM accounts WHERE id = ? RETURNING secret_id',
      [id]
    );

    if (!removed) {
      throw notFound(`account ${id} not found`);
    }

    await forgetAccountWindows(deps, id);

    if (removed.secret_id) {
      await deps.secretsService.release(removed.secret_id);
    }
  });

/**
 * Notes that a run used an account.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - The account id
 * @returns {Promise<void>}
 */
export const markUsed = async ({ store, clock }, id) => {
  await store.run('UPDATE accounts SET last_used_at = ? WHERE id = ?', [
    clock.now(),
    id,
  ]);
};
