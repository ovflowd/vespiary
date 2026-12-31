import { can, projectResource } from '#access/index.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { fromJson } from '#store/columns.mjs';

import { getValue, setValue } from './kv.mjs';
import { toPeople } from './people-read.mjs';

/** @import { KvService, ServiceDeps } from './types.d.ts' */
/** @typedef {{ id: string, name: string }} Approver */
/** @typedef {Approver & { projects: string[] | null }} Right Where somebody
 * can approve landings: null for every project, as an owner */

const LOST = 'landing.approvers.lost';

/**
 * Everyone who can approve landings anywhere: an owner with a passkey.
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
 * Everyone with a passkey, and where each may approve a landing.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Right[]>} The people, those who may nowhere included
 */
export const landingRights = async ({ store }) => {
  const rows = await store.all(
    'SELECT * FROM people WHERE id IN (SELECT person_id FROM webauthn_credentials) ORDER BY name'
  );
  const people = await toPeople(store, rows);
  const projects = await store.all('SELECT id, name FROM projects');

  return people.map(person => ({
    id: person.id,
    name: person.name,
    projects: can(person, 'instance.owner')
      ? null
      : projects.flatMap(({ id, name }) =>
          can(person, 'decision.authorize', projectResource({ id, name }))
            ? [id]
            : []
        ),
  }));
};

/**
 * Remembers who could approve a project's landings before a change and cannot
 * after it, in the transaction of the change. Without it, one approver could
 * take the right from the other and approve their own work a moment later.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {Right[]} before - Who could approve where
 * @param {Right[]} after - Who still can
 * @returns {Promise<void>}
 */
export const rememberLost = async (deps, before, after) => {
  const kept = new Map(after.map(({ id, projects }) => [id, projects]));
  const now = deps.clock.now();

  for (const { id, name, projects } of before) {
    const still = kept.has(id) ? kept.get(id) : [];

    if (still === null || still === undefined) {
      continue;
    }

    // Nothing to name for a former owner: every project counts.
    const gone = projects?.filter(project => !still.includes(project)) ?? null;

    if (gone?.length === 0) {
      continue;
    }

    const held = await getValue(deps, LOST, id, { lock: true });
    const earlier = held?.until > now ? (held.projects ?? null) : [];

    await setValue(deps, {
      namespace: LOST,
      key: id,
      value: {
        name,
        until: now + DAY_MS,
        projects: earlier && gone && [...new Set([...earlier, ...gone])],
      },
    });
  }
};

/**
 * Who could approve a project's landings until less than a day ago.
 *
 * @param {Pick<KvService, 'get' | 'keys'>} kv - The kv service
 * @param {number} now - The current time
 * @param {string} project - The project's id
 * @returns {Promise<(Approver & { until: number })[]>} The people, and until
 * when they still count
 */
export const lostApprovers = async (kv, now, project) => {
  const lost = [];
  const ids = await kv.keys(LOST);

  for (const id of ids) {
    const entry = await kv.get(LOST, id);

    // What an earlier release stored names no project and counts in all.
    if (entry?.until > now && (entry.projects?.includes(project) ?? true)) {
      lost.push({ id, name: entry.name, until: entry.until });
    }
  }

  return lost;
};
