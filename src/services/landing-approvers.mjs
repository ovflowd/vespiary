import { can, projectResource } from '#access/index.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';

import { getValue, setValue } from './kv.mjs';
import { toPeople } from './people-read.mjs';

/** @import { KvService, ServiceDeps } from './types.d.ts' */
/** @typedef {{ id: string, name: string }} Approver */
/** @typedef {{ id: string | null, name: string }} Place A project */
/** @typedef {Approver & { projects: string[] | null }} Right Where somebody
 * can approve landings: null for every project, as an owner */

const LOST = 'landing.approvers.lost';

/** @param {ServiceDeps['store']} store - The store
 * @returns {ReturnType<typeof toPeople>} Everyone with a passkey */
const passkeyHolders = async store => {
  const rows = await store.all(
    'SELECT * FROM people WHERE id IN (SELECT person_id FROM webauthn_credentials) ORDER BY name'
  );
  return toPeople(store, rows);
};

/** @param {Awaited<ReturnType<typeof toPeople>>[number]} person - Somebody
 * @param {Place} project - Where
 * @returns {boolean} Whether their rights let them approve landings there */
const approvesIn = (person, { id, name }) =>
  can(person, 'decision.authorize', projectResource({ id: id ?? '', name }));

/** Stands for a project nobody was given a right on by name. */
const UNNAMED = { id: '', name: '' };

/** Where a number has to be reachable: on the project it is for, or for the
 * rule of all projects on each Git project that follows it.
 * @param {ServiceDeps['store']} store - The store
 * @param {Place} [project] - The one project, if it is for one
 * @returns {Promise<Place[]>} At least one */
const boundBy = async (store, project) => {
  if (project) {
    return [project];
  }
  const rows = await store.all(
    "SELECT id, name, provider_overrides FROM projects WHERE source_kind = 'git' ORDER BY name"
  );
  const following = rows.filter(row => {
    const overrides = /** @type {Record<string, any>} */ (
      fromJson(row.provider_overrides, {})
    );
    return overrides.rules?.minApprovals === undefined;
  });

  return following.length
    ? following.map(({ id, name }) => ({ id: String(id), name: String(name) }))
    : [UNNAMED];
};

/**
 * Refuses a number of approvals that cannot be reached: more than the people
 * with a passkey who may approve landings there. One can always be asked for.
 *
 * @param {ServiceDeps} deps - The store
 * @param {number} wanted - The new minimum
 * @param {Place} [project] - The one project, if it is for one
 * @returns {Promise<void>}
 */
export const assertReachable = async ({ store }, wanted, project) => {
  const people = await passkeyHolders(store);
  const places = await boundBy(store, project);
  const [{ name, count }] = places
    .map(place => ({
      name: place.name,
      count: people.filter(person => approvesIn(person, place)).length,
    }))
    .toSorted((a, b) => a.count - b.count);

  if (wanted > Math.max(1, count)) {
    const where = name ? `the project ${name}` : 'every project';
    throw invalid(
      `Only ${count} ${count === 1 ? 'person' : 'people'} can approve landings of ${where}, so ${wanted} approvals can never be reached`
    );
  }
};

/**
 * Everyone with a passkey, and where each may approve a landing.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Right[]>} The people, those who may nowhere included
 */
export const landingRights = async ({ store }) => {
  const people = await passkeyHolders(store);
  const projects = await store.all('SELECT id, name FROM projects');

  return people.map(person => ({
    id: person.id,
    name: person.name,
    projects: can(person, 'instance.owner')
      ? null
      : projects.flatMap(({ id, name }) =>
          approvesIn(person, { id: String(id), name: String(name) })
            ? [String(id)]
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
