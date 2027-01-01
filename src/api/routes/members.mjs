import { z } from 'zod';

import { GROUPS, grantsOf } from '#access/groups.mjs';
import { assertConfirmed } from '#access/sensitive.mjs';
import { forbidden, invalid, notFound } from '#core/errors.mjs';
import {
  assertMayGrant,
  assertOnlyIn,
  inPlace,
  mayGrant,
} from '#services/members.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAction } from '../auth/guard.mjs';
import {
  assertMayIn,
  holdsEverywhere,
  isPerson,
  principalOf,
} from '../auth/rights.mjs';
import { visibleProject } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { personAction } from '../sensitive-words.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { Membership } from '#services/types.d.ts' */
/** @import { PersonCheck } from '#services/people.mjs' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */

export const groupsBody = z.strictObject({
  project: z.string().trim().min(1).max(100).nullable(),
  groups: z.array(z.string().trim().min(1).max(64)).max(32),
});

/**
 * The groups somebody has in a project, or in every project.
 *
 * @param {readonly Membership[]} groups - What they are in
 * @param {{ id: string, name: string } | null} project - Where, null for every
 * project
 * @returns {{ id: string | null, name: string | null, everywhere: boolean }[]}
 * Each group, and whether they have it in every project
 */
const groupsIn = (groups, project) =>
  groups.flatMap(({ group, name, projects }) =>
    projects === null ||
    (project && [project.id, project.name].some(one => projects.includes(one)))
      ? [{ id: group, name, everywhere: projects === null }]
      : []
  );

/**
 * Who has a group in a project, by name, and which groups the caller may give
 * there.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The members and the groups
 */
const listMembers = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  const project = await visibleProject(ctx.services, auth, id);

  assertMayIn(auth, 'manage', project);

  const people = await ctx.services.people.list();
  const groups = await ctx.services.groups.list();

  return {
    members: people.flatMap(person => {
      const held = groupsIn(grantsOf(person), project);

      return held.length > 0
        ? [{ id: person.id, name: person.name, groups: held }]
        : [];
    }),
    groups: groups
      .filter(
        group =>
          group.id !== 'approver' &&
          (auth.role === 'admin' ||
            mayGrant(
              principalOf(auth),
              { group: group.id, permissions: group.permissions },
              project
            ))
      )
      .map(({ id: group, name }) => ({ id: group, name })),
  };
};

/**
 * The project the groups are for, once the caller may manage it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {string | null} idOrName - The project, null for every project
 * @returns {Promise<{ id: string, name: string } | null>} The project
 */
const managed = async (ctx, auth, idOrName) => {
  if (idOrName === null) {
    if (auth.role !== 'admin' && !holdsEverywhere(auth, 'manage')) {
      throw forbidden('only who manages every project may do this');
    }

    return null;
  }

  const project = await visibleProject(ctx.services, auth, idOrName);

  assertMayIn(auth, 'manage', project);

  return project;
};

/**
 * The check inside the write: the change stays in its place, is one the caller
 * may make, and then has a fresh passkey for what it gives.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {{ place: string | null, projects: { id: string, name: string }[] }}
 * scope - The place, and every project
 * @returns {PersonCheck} The check
 */
const checkedChange =
  (ctx, auth, { place, projects }) =>
  async (before, after, changes) => {
    assertOnlyIn(before, after, place);

    if (auth.role !== 'admin') {
      assertMayGrant(principalOf(auth), { before, after }, projects);
    }

    await assertConfirmed(ctx, auth, personAction(before, after, changes));
  };

/**
 * Sets the groups somebody has in one project, or in every project, and
 * nothing else about them.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} Who it is, and their groups there
 */
const setGroups = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = validate(groupsBody, request.body, 'body');
  const auth = authOf(request);
  const project = await managed(ctx, auth, body.project);
  const place = project?.id ?? null;
  const person = await ctx.services.people.get(id);

  // No alias or other case: a name is not for guessing who else there is.
  if (person.id !== id && person.name !== id) {
    throw notFound(`person ${id} not found`);
  }

  const known = await ctx.services.groups.list();
  const unknown = body.groups.find(
    group => !Object.hasOwn(GROUPS, group) && !known.some(g => g.id === group)
  );

  if (unknown) {
    throw invalid(`unknown group ${unknown}`);
  }

  const projects = await ctx.services.projects.list();
  const changed = await ctx.services.people.update(
    person.id,
    { groups: inPlace(person, place, body.groups) },
    {
      keepLastPasskey: isPerson(auth),
      check: checkedChange(ctx, auth, { place, projects }),
    }
  );

  await audit(ctx.services, request, {
    action: 'person.update',
    target: changed.id,
    data: body,
  });

  return {
    id: changed.id,
    name: changed.name,
    groups: groupsIn(changed.groups, project),
  };
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/projects/:id/members',
    preHandler: requireAction('manage'),
    handler: listMembers,
  },
  {
    method: 'PUT',
    url: '/people/:id/groups',
    noToken: true,
    preHandler: requireAction('manage'),
    // Compared with the person as they are, inside the write.
    sensitive: { lines: ['access'] },
    handler: setGroups,
  },
];

/**
 * Who is in which group, for those who manage a project.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerMemberRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
