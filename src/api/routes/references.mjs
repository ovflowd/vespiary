import { z } from 'zod';

import { reads } from '#access/feeds.mjs';
import { orchestratorSpecs } from '#orchestrator/instances.mjs';
import { hostKind } from '#services/issues/references.mjs';
import { readableProjects, sharesProject } from '#services/read-scope.mjs';

import { authOf } from '../auth/caller.mjs';
import { requireRole } from '../auth/guard.mjs';
import { readScope, visibleProject } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import {RouteContext, RouteSpec} from '../types.d.ts' */

/** @import { IssueItem } from '#services/issues/types.d.ts' */
/** @typedef {{ id: string, title: string, roles: string[], url: string }} DirectoryReference */

export const referenceQuery = z.strictObject({
  ref: z.string().trim().min(1).max(500),
  project: z.string().min(1).max(100).optional(),
});
export const referenceSearch = z.strictObject({
  q: z.string().max(120),
  repo: z.string().max(300).optional(),
  host: hostKind.optional(),
  project: referenceQuery.shape.project,
  kind: z.enum(['issue', 'pull', 'person']).optional(),
});

/**
 * Public directory fields for autocomplete and mention cards.
 * @param {RouteContext} ctx - Daemon services
 * @param {string} query - Name, alias or id prefix
 * @param {readonly string[]|null} scope - Caller projects
 * @param {string} [projectId] - Directory project
 * @returns {Promise<DirectoryReference[]>}
 * Up to 12 matches, with exact ids ranked first.
 */
async function people(ctx, query, scope, projectId) {
  const everyone = await ctx.services.people.list();
  const humans = [];
  for (const person of everyone) {
    const recipient = await readableProjects(ctx.services.projects, person);
    if (sharesProject(scope, recipient, projectId)) {
      humans.push(person);
    }
  }
  let section;
  if (scope === null) {
    section = await ctx.services.settings.get('orchestrator');
  }
  const results = [
    ...humans.map(person => ({
      id: person.id,
      title: person.name,
      roles: person.roles,
      aliases: person.aliases,
      url: `#/profile/${encodeURIComponent(person.id)}`,
    })),
    ...(section ? orchestratorSpecs(section) : [])
      .filter(item => item.enabled)
      .map(item => ({
        id: `agent-${item.id}`,
        title: item.id,
        roles: ['Orchestrator'],
        aliases: [],
        url: `#/profile/${encodeURIComponent(`agent-${item.id}`)}`,
      })),
  ];
  const q = query.toLowerCase();
  return results
    .filter(person =>
      [person.id, person.title, ...person.aliases].some(name =>
        name.toLowerCase().includes(q)
      )
    )
    .toSorted(
      (a, b) =>
        Number(b.id === q) - Number(a.id === q) ||
        Number(b.title.toLowerCase().startsWith(q)) -
          Number(a.title.toLowerCase().startsWith(q)) ||
        a.title.localeCompare(b.title)
    )
    .slice(0, 12)
    .map(({ aliases: _aliases, ...person }) => person);
}

/** @type {RouteSpec[]} */
const routes = [
  {
    method: 'GET',
    url: '/references/resolve',
    preHandler: requireRole('admin', 'observer', 'operator'),
    /**
     * Resolve directory entries under the caller’s read scope.
     * @param {RouteContext} ctx - Daemon services
     * @param {FastifyRequest} request - Caller and query
     * @param {FastifyReply} reply - Cache controls
     * @returns {Promise<{ item: DirectoryReference | IssueItem | null }>}
     * A visible match, or null when the reference cannot be resolved.
     */
    async handler(ctx, request, reply) {
      const { ref, project } = validate(referenceQuery, request.query, 'query');
      const auth = authOf(request);
      const scope = await readScope(ctx.services, auth);
      let current;
      if (project) {
        current = await visibleProject(ctx.services, auth, project);
      }
      reply.header('Cache-Control', 'private, no-store');
      // A reference follows what it names: a person, or a project's issue.
      const named = ref.startsWith('@') ? 'people:read' : 'projects:read';
      if (!reads(auth, named)) {
        return { item: null };
      }
      if (ref.startsWith('@')) {
        const matches = await people(ctx, ref.slice(1), scope, current?.id);
        return {
          item: matches.find(person => person.id === ref.slice(1)) ?? null,
        };
      }
      const item = await ctx.services.issues.lookup(scope, ref, current);
      return { item };
    },
  },
  {
    method: 'GET',
    url: '/references/search',
    preHandler: requireRole('admin', 'observer', 'operator'),
    /**
     * Resolve directory entries under the caller’s read scope.
     * @param {RouteContext} ctx - Daemon services
     * @param {FastifyRequest} request - Caller and query
     * @param {FastifyReply} reply - Cache controls
     * @returns {Promise<{ items: DirectoryReference[] | IssueItem[] }>}
     * Matches for the requested kind of reference.
     */
    async handler(ctx, request, reply) {
      const { kind, ...query } = validate(
        referenceSearch,
        request.query,
        'query'
      );
      reply.header('Cache-Control', 'private, no-store');
      const auth = authOf(request);
      const scope = await readScope(ctx.services, auth);
      if (!reads(auth, kind === 'person' ? 'people:read' : 'projects:read')) {
        return { items: [] };
      }
      if (kind === 'person') {
        let current;
        if (query.project) {
          current = await visibleProject(ctx.services, auth, query.project);
        }
        const items = await people(ctx, query.q, scope, current?.id);
        return { items };
      }
      const items = await ctx.services.issues.search(scope, { ...query, kind });
      return { items };
    },
  },
];

/**
 * Serve reference metadata through the daemon so credentials remain server side.
 * @param {FastifyInstance} app - API
 * @param {RouteContext} ctx - Daemon services
 */
export const registerReferenceRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, routes);
};
