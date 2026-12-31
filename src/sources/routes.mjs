import { z } from 'zod';

import { audit } from '#api/audit.mjs';
import { authOf } from '#api/auth/caller.mjs';
import { requireAction, requireAdmin, requireRead } from '#api/auth/guard.mjs';
import { assertMayIn } from '#api/auth/rights.mjs';
import { readScope, visibleProject } from '#api/auth/scope/visibility.mjs';
import { MAX_ID_LENGTH } from '#api/constants.mjs';
import { mountRoutes } from '#api/mount-routes.mjs';
import { validate } from '#api/validation.mjs';
import { invalid, notFound } from '#core/errors.mjs';
import { requireTerms, recordTerms } from '#integrations/terms.mjs';
import { idCursor } from '#services/input-schemas.mjs';
import { isFileProject } from '#services/projects.mjs';
import { seesProject } from '#services/read-scope.mjs';

import { WRITE_STATES } from './constants.mjs';
import { fileDiff, writeFiles } from './diff.mjs';
import {
  browseRemote,
  pinRemoteKey,
  refreshSnapshot,
  scanRemoteKeys,
  snapshotState,
} from './manager.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { SourceWrite, SourcesDeps } from './types.d.ts' */

/** @typedef {ModuleContext & { sources: () => SourcesDeps }} SourcesRouteContext */

export const remoteParams = z.strictObject({
  id: z.string().min(1).max(MAX_ID_LENGTH),
});
export const browseQuery = z.object({ path: z.string().max(4096).default('') });
export const pinBody = z.strictObject({
  fingerprint: z.string().trim().min(8).max(128),
});
export const diffQuery = z.object({ path: z.string().min(1).max(4096) });
export const writesQuery = z.object({
  before: idCursor.optional(),
  project: z.string().min(1).max(MAX_ID_LENGTH).optional(),
  state: z.enum(WRITE_STATES).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

/**
 * What an audit row may say about a remote: never its key or password.
 *
 * @param {unknown} body - The request body
 * @returns {Record<string, unknown>} The body without secrets
 */
const withoutSecrets = body => {
  const {
    privateKey: _key,
    password: _password,
    ...rest
  } = /** @type {Record<string, unknown>} */ (body ?? {});

  return rest;
};

/**
 * The projects using a remote, by name: those the caller may read about.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {string} id - The remote's id
 * @returns {Promise<string[]>} The project names
 */
const usersOf = async (ctx, request, id) => {
  const usedBy = await ctx.services.fileRemotes.usedBy(id);
  const scope = await readScope(ctx.services, authOf(request));

  if (scope === null) {
    return usedBy;
  }

  const projects = await ctx.services.projects.list();
  const visible = new Set(
    projects
      .filter(project => scope.includes(project.id))
      .map(project => project.name)
  );

  return usedBy.filter(name => visible.has(name));
};

/**
 * Every file remote, and the projects using each.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ remotes: unknown[] }>} The remotes
 */
const listRemotes = async (ctx, request) => {
  const remotes = await ctx.services.fileRemotes.list();
  const withUsers = [];

  for (const remote of remotes) {
    const usedBy = await usersOf(ctx, request, remote.id);

    withUsers.push({ ...remote, usedBy });
  }

  return { remotes: withUsers };
};

/**
 * One file remote.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The remote
 */
const getRemote = async (ctx, request) => {
  const { id } = validate(remoteParams, request.params, 'params');
  const remote = await ctx.services.fileRemotes.get(id);
  const usedBy = await usersOf(ctx, request, remote.id);

  return { ...remote, usedBy };
};

/**
 * Adds a file remote; the service validates the body.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The remote (201)
 */
const createRemote = async (ctx, request, reply) => {
  const receipt = await requireTerms(ctx.services, request, '/sources/remotes');
  return ctx.services.kv.transaction(async () => {
    const remote = await ctx.services.fileRemotes.create(
      /** @type {any} */ (request.body ?? {})
    );

    await recordTerms(ctx.services, receipt, remote.id);
    await audit(ctx.services, request, {
      action: 'source.remote.create',
      target: remote.id,
      data: withoutSecrets(request.body),
    });
    reply.status(201);

    return remote;
  });
};

/**
 * Changes a file remote's fields or credential.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The remote
 */
const updateRemote = async (ctx, request) => {
  const { id } = validate(remoteParams, request.params, 'params');
  return ctx.services.kv.transaction(async () => {
    const remote = await ctx.services.fileRemotes.update(
      id,
      /** @type {any} */ (request.body ?? {})
    );

    await audit(ctx.services, request, {
      action: 'source.remote.update',
      target: remote.id,
      data: withoutSecrets(request.body),
    });

    return remote;
  });
};

/**
 * Removes a file remote no project uses.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const removeRemote = async (ctx, request, reply) => {
  const { id } = validate(remoteParams, request.params, 'params');
  const remote = await ctx.services.fileRemotes.get(id);

  return ctx.services.kv.transaction(async () => {
    await ctx.services.fileRemotes.remove(remote.id);
    await audit(ctx.services, request, {
      action: 'source.remote.delete',
      target: remote.id,
      data: { name: remote.name },
    });
    reply.status(204);
  });
};

/**
 * The host keys an SSH remote's server offers now.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The keys and the current pin
 */
const scanKeys = async (ctx, request) => {
  const { id } = validate(remoteParams, request.params, 'params');
  const remote = await ctx.services.fileRemotes.get(id);
  const keys = await scanRemoteKeys(ctx.sources(), remote.id);

  return { keys, pinned: remote.hostKey };
};

/**
 * Pins the host key with the fingerprint an admin confirmed.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The remote
 */
const pinKey = async (ctx, request) => {
  const { id } = validate(remoteParams, request.params, 'params');
  const { fingerprint } = validate(pinBody, request.body, 'body');
  const before = await ctx.services.fileRemotes.get(id);
  const remote = await pinRemoteKey(ctx.sources(), before.id, {
    fingerprint,
    by: authOf(request).actor,
  });

  await audit(ctx.services, request, {
    action: before.hostKey ? 'source.remote.repin' : 'source.remote.pin',
    target: remote.id,
    data: {
      fingerprint,
      previous: before.hostKey?.fingerprint ?? null,
    },
  });

  return remote;
};

/**
 * Lists a folder of a remote: the import dialog's browser and the test.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The folder's entries
 */
const browse = async (ctx, request) => {
  const { id } = validate(remoteParams, request.params, 'params');
  const { path } = validate(browseQuery, request.query, 'query');
  const entries = await browseRemote(
    ctx.sources(),
    id,
    path.replaceAll(/^\/+|\/+$/gu, '')
  );

  return { path, entries };
};

/**
 * Tests a remote: its root is listed with the stored credential.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} Whether it worked, and what failed
 */
const testRemote = async (ctx, request) => {
  const { id } = validate(remoteParams, request.params, 'params');
  const remote = await ctx.services.fileRemotes.get(id);
  let outcome;

  try {
    const entries = await browseRemote(ctx.sources(), remote.id, '');

    outcome = { ok: true, entries: entries.length, error: null };
  } catch (error) {
    outcome = {
      ok: false,
      entries: 0,
      error: /** @type {Error} */ (error).message,
    };
  }

  await audit(ctx.services, request, {
    action: 'source.remote.test',
    target: remote.id,
    data: { ok: outcome.ok },
  });

  return outcome;
};

/**
 * A file project by id or name, refusing any other kind.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<Project>} The project
 */
const fileProject = async (ctx, request) => {
  const { id } = validate(remoteParams, request.params, 'params');
  const project = await visibleProject(ctx.services, authOf(request), id);

  if (!isFileProject(project)) {
    throw invalid(`project ${project.name} is not a file project`);
  }

  return project;
};

/**
 * What the last pull of a file project found.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The snapshot state, null before the first
 */
const getSnapshot = async (ctx, request) => {
  const project = await fileProject(ctx, request);
  const state = await snapshotState(ctx.sources(), project);

  return { project: project.name, snapshot: state };
};

/**
 * Pulls a file project's snapshot now.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The new snapshot state
 */
const pullProject = async (ctx, request) => {
  const project = await fileProject(ctx, request);
  assertMayIn(authOf(request), 'steer', project);
  const state = await refreshSnapshot(ctx.sources(), project, { force: true });

  await audit(ctx.services, request, {
    action: 'source.pull',
    target: project.id,
    data: { commit: state.commit, changed: state.changed },
  });

  return { project: project.name, snapshot: state };
};

/**
 * Writes back to file remotes, newest first; of the caller's projects, when
 * it is limited to some.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The writes
 */
const listWrites = async (ctx, request) => {
  const query = validate(writesQuery, request.query, 'query');
  const auth = authOf(request);
  const projectIds = await readScope(ctx.services, auth);
  let projectId;

  if (query.project) {
    const project = await visibleProject(ctx.services, auth, query.project);

    projectId = project.id;
  }

  const writes = await ctx.services.sourceWrites.list({
    projectId,
    projectIds,
    states: query.state ? [query.state] : undefined,
    before: query.before,
    limit: query.limit,
  });

  return { writes };
};

/**
 * A write back the caller may read about, and its project. One of a
 * project out of the caller's scope is not found.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ write: SourceWrite, project: { id: string, name: string } }>}
 * The write and its project
 */
const visibleWrite = async (ctx, request) => {
  const { id } = validate(remoteParams, request.params, 'params');
  const write = await ctx.services.sourceWrites.get(id);
  const scope = await readScope(ctx.services, authOf(request));

  if (!seesProject(scope, write.projectId)) {
    throw notFound(`source write ${id} not found`);
  }

  const project = await ctx.services.projects.get(write.projectId);

  return { write, project };
};

/**
 * What happens to each file of a write back, with line counts.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The files and the paths left out
 */
const listWriteFiles = async (ctx, request) => {
  const { write, project } = await visibleWrite(ctx, request);
  const files = await writeFiles(ctx.sources(), project, write);

  return { write: write.id, files, skipped: write.skipped };
};

/**
 * The unified diff of one file of a write back.
 *
 * @param {SourcesRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The diff
 */
const getWriteDiff = async (ctx, request) => {
  const { write, project } = await visibleWrite(ctx, request);
  const { path } = validate(diffQuery, request.query, 'query');

  return fileDiff(ctx.sources(), project, write, path);
};

/** @type {RouteSpec<SourcesRouteContext>[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/sources/remotes',
    preHandler: requireRead(),
    handler: listRemotes,
  },
  {
    method: 'POST',
    url: '/sources/remotes',
    preHandler: requireAdmin(),
    handler: createRemote,
  },
  {
    method: 'GET',
    url: '/sources/remotes/:id',
    preHandler: requireRead(),
    handler: getRemote,
  },
  {
    method: 'PATCH',
    url: '/sources/remotes/:id',
    preHandler: requireAdmin(),
    handler: updateRemote,
  },
  {
    method: 'DELETE',
    url: '/sources/remotes/:id',
    preHandler: requireAdmin(),
    handler: removeRemote,
  },
  {
    method: 'POST',
    url: '/sources/remotes/:id/scan',
    preHandler: requireAdmin(),
    handler: scanKeys,
  },
  {
    method: 'POST',
    url: '/sources/remotes/:id/pin',
    preHandler: requireAdmin(),
    handler: pinKey,
  },
  {
    method: 'POST',
    url: '/sources/remotes/:id/test',
    preHandler: requireAdmin(),
    handler: testRemote,
  },
  {
    method: 'GET',
    url: '/sources/remotes/:id/browse',
    preHandler: requireAdmin(),
    handler: browse,
  },
  {
    method: 'GET',
    url: '/sources/writes',
    preHandler: requireRead(),
    handler: listWrites,
  },
  {
    method: 'GET',
    url: '/sources/writes/:id/files',
    preHandler: requireRead(),
    handler: listWriteFiles,
  },
  {
    method: 'GET',
    url: '/sources/writes/:id/diff',
    preHandler: requireRead(),
    handler: getWriteDiff,
  },
  {
    method: 'GET',
    url: '/projects/:id/snapshot',
    preHandler: requireRead(),
    handler: getSnapshot,
  },
  {
    method: 'POST',
    url: '/projects/:id/pull',
    preHandler: requireAction('steer'),
    handler: pullProject,
  },
];

/**
 * Mounts the file remote, snapshot and write-back routes.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {SourcesRouteContext} ctx - The module context and the sources
 * dependencies
 * @returns {void}
 */
export const registerSourceRoutes = (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
