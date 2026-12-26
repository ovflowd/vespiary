import { can } from '#access/index.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { fromJson } from '#store/columns.mjs';

import { setValue } from './kv.mjs';

/** @import { KvService, ServiceDeps } from './types.d.ts' */
/** @typedef {{ id: string, name: string }} Approver */

const LOST = 'landing.approvers.lost';

/**
 * Everyone who can approve landings: an owner with a passkey.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Approver[]>} The people
 */
export const landingApprovers = async ({ store }) => {
  const rows = await store.all(
    'SELECT id, name, roles FROM people WHERE id IN (SELECT person_id FROM webauthn_credentials) ORDER BY name'
  );

  return rows
    .filter(({ roles }) =>
      can({ roles: fromJson(roles, []) }, 'decision.authorize')
    )
    .map(({ id, name }) => ({ id, name }));
};

/**
 * Remembers who could approve before a change and cannot after it, in the
 * transaction of the change. Without it, one owner could take the right from
 * the other and approve their own work a moment later.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {Approver[]} before - Who could approve
 * @param {Approver[]} after - Who still can
 * @returns {Promise<void>}
 */
export const rememberLost = async (deps, before, after) => {
  const left = new Set(after.map(({ id }) => id));

  for (const { id, name } of before.filter(person => !left.has(person.id))) {
    await setValue(deps, {
      namespace: LOST,
      key: id,
      value: { name, until: deps.clock.now() + DAY_MS },
    });
  }
};

/**
 * Who could approve landings until less than a day ago.
 *
 * @param {Pick<KvService, 'get' | 'keys'>} kv - The kv service
 * @param {number} now - The current time
 * @returns {Promise<(Approver & { until: number })[]>} The people, and until
 * when they still count
 */
export const lostApprovers = async (kv, now) => {
  const lost = [];
  const ids = await kv.keys(LOST);

  for (const id of ids) {
    const entry = await kv.get(LOST, id);

    if (entry?.until > now) {
      lost.push({ id, name: entry.name, until: entry.until });
    }
  }

  return lost;
};
