import { approvesForServer, isGranted } from '#access/groups.mjs';
import { conflict, forbidden, invalid } from '#core/errors.mjs';

/** @import { Principal } from '#access/groups.mjs' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { Permission, Person } from './types.d.ts' */

/**
 * One group somebody has in one place.
 *
 * @typedef {object} Grant
 * @property {string | null} group - Its id, null for a list of actions from
 * before groups
 * @property {string | null} name - Its name
 * @property {readonly Permission[]} permissions - What it gives
 * @property {string | null} project - The project's id, null for every project
 */

/** Given and taken only by an owner of the project. */
const FOR_OWNERS = new Set(['owner', 'admin']);

/**
 * Whether somebody who is no owner of the server may give or take a group in a
 * place: they manage it there, hold all the group gives there, and the group
 * approves nothing that belongs to the server.
 *
 * @param {Principal} actor - Who gives or takes
 * @param {Pick<Grant, 'group' | 'permissions'>} grant - The group
 * @param {{ id: string, name: string } | null} project - Where, null for every
 * project
 * @returns {boolean} True when they may
 */
export const mayGrant = (actor, { group, permissions }, project) =>
  isGranted(actor, 'manage', project) &&
  (!FOR_OWNERS.has(String(group)) ||
    (project !== null && isGranted(actor, 'own', project))) &&
  permissions.every(permission => isGranted(actor, permission, project)) &&
  !approvesForServer({
    group,
    name: null,
    permissions: [...permissions],
    projects: project && [project.id],
  });

/**
 * @param {Person | null} person - The person, null for nobody
 * @returns {Map<string, Grant>} Each group in each place they have it
 */
const grantsByPlace = person =>
  new Map(
    (person?.groups ?? []).flatMap(({ projects, ...group }) =>
      (projects ?? [null]).map(project => [
        JSON.stringify([group.group, project]),
        { ...group, project },
      ])
    )
  );

/**
 * What a change of somebody's groups gives and takes.
 *
 * @param {Person | null} before - Who they are, null when they are added
 * @param {Person | null} after - Who they become, null when they are removed
 * @returns {Grant[]} Every group in a place that only one of the two has
 */
const changedGrants = (before, after) => {
  const [held, next] = [grantsByPlace(before), grantsByPlace(after)];

  return [
    ...[...held].filter(([key]) => !next.has(key)),
    ...[...next].filter(([key]) => !held.has(key)),
  ].map(([, grant]) => grant);
};

/**
 * Refuses a change of somebody's groups that an actor who is no owner of the
 * server may not make. An owner of the server, and whoever has a list of
 * actions from before groups, are changed by an owner alone.
 *
 * @param {Principal} actor - Who makes the change
 * @param {{ before: Person | null, after: Person | null }} change - The person
 * before and after it
 * @param {readonly { id: string, name: string }[]} projects - Every project
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN`
 */
export const assertMayGrant = (actor, { before, after }, projects) => {
  if (
    before?.roles.includes('owner') ||
    before?.groups.some(({ group }) => group === null)
  ) {
    throw forbidden(`only an owner may change what ${before.name} may do`);
  }

  for (const grant of changedGrants(before, after)) {
    const project =
      grant.project === null
        ? null
        : (projects.find(({ id }) => id === grant.project) ?? {
            id: grant.project,
            name: grant.project,
          });

    if (!mayGrant(actor, grant, project)) {
      throw forbidden(
        `you may not give or take ${grant.name} in ${project?.name ?? 'every project'}`
      );
    }
  }
};

/**
 * Somebody's memberships with what they have in one place replaced. For a
 * project, what they have in every project stays. For every project, a group
 * they had in some projects only keeps those unless it is one of the new ones.
 *
 * @param {Person} person - The person as they are
 * @param {string | null} project - The place
 * @param {string[]} groups - The ids of the groups they are to have there
 * @returns {{ group: string, projects: string[] | null }[]} The memberships
 */
export const inPlace = (person, project, groups) => {
  const held = person.groups.map(({ group, name, projects }) => {
    if (group === null) {
      throw invalid(
        `${person.name} has a list of actions from before groups: change them as a person first`
      );
    }

    return { group, name, projects };
  });
  const wanted = new Set(groups);

  if (project === null) {
    return [
      ...held.flatMap(({ group, projects }) =>
        projects && !wanted.has(group) ? [{ group, projects }] : []
      ),
      ...[...wanted].map(group => ({ group, projects: null })),
    ];
  }

  /** @type {{ group: string, projects: string[] | null }[]} */
  const next = [];

  for (const { group, name, projects } of held) {
    if (projects === null) {
      if (wanted.delete(group)) {
        throw invalid(`${person.name} has ${name} in every project already`);
      }

      next.push({ group, projects });
      continue;
    }

    const others = projects.filter(id => id !== project);
    const list = wanted.delete(group) ? [...others, project] : others;

    if (list.length > 0) {
      next.push({ group, projects: list });
    }
  }

  return [
    ...next,
    ...[...wanted].map(group => ({ group, projects: [project] })),
  ];
};

/**
 * Refuses a write that would change more than the place it was worked out for,
 * as when the person changed in the meantime.
 *
 * @param {Person} before - The person as they are
 * @param {Person} after - As they would be
 * @param {string | null} project - The place
 * @returns {void}
 * @throws {VespiaryError} `E_CONFLICT`
 */
export const assertOnlyIn = (before, after, project) => {
  const everywhere = new Set(
    after.groups.flatMap(({ group, projects }) =>
      projects === null ? [group] : []
    )
  );
  const outside = changedGrants(before, after).some(
    grant =>
      grant.project !== project &&
      !(project === null && everywhere.has(grant.group))
  );

  if (outside) {
    throw conflict(`${before.name} was changed meanwhile: try again`);
  }
};
