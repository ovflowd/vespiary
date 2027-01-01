import { z } from 'zod';

import { audit } from '#api/audit.mjs';
import { authOf } from '#api/auth/caller.mjs';
import { requireAdmin } from '#api/auth/guard.mjs';
import { queryFlag } from '#api/query-schemas.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { invalid } from '#core/errors.mjs';

import { MAX_LS_DEPTH } from './constants.mjs';
import { createNodeFiles } from './primary.mjs';
import { requesterOf } from './requester.mjs';
import { unstage, verifiedFile } from './transfer.mjs';
import { waitingFileRoutes } from './waiting-routes.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/** The largest file an admin uploads to drop on a node, in one request. */
const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;

const rootName = z.string().min(1).max(32);
const relPath = z.string().max(1024);

export const lsQuery = z.strictObject({
  root: rootName,
  path: relPath.optional(),
  depth: z.coerce.number().int().min(1).max(MAX_LS_DEPTH).optional(),
});

export const statQuery = z.strictObject({
  root: rootName,
  path: relPath,
  hash: queryFlag,
});

export const contentQuery = z.strictObject({
  root: rootName,
  path: relPath.min(1),
});

export const putQuery = z.strictObject({
  root: rootName,
  name: z.string().min(1).max(200),
});

export const policyBody = z.strictObject({
  readFetch: z.enum(['ask', 'deny']).optional(),
  outboxFetch: z.enum(['auto', 'ask', 'deny']).optional(),
  writes: z.enum(['ask', 'deny']).optional(),
  disabledRoots: z.array(rootName).max(32).optional(),
  queueWhileAsleep: z.boolean().optional(),
});

/**
 * A file name for a Content-Disposition header: plain ASCII, quotes and
 * separators replaced, plus the UTF-8 form.
 *
 * @param {string} name - The name
 * @returns {string} The header value
 */
const disposition = name => {
  const ascii = name.replaceAll(/[^\w.() -]/g, '_');

  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};

/**
 * Every node with `files` and what it shares.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<object>} The nodes
 */
const listNodes = async ctx => {
  const nodes = await createNodeFiles(ctx).list();

  return { nodes };
};

/**
 * One node's roots and policy.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<object>} The manifest and policy
 */
const nodeRoots = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  return createNodeFiles(ctx).roots(id);
};

/**
 * Lists a folder on a node.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<object>} The listing
 */
const listFolder = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const query = validate(lsQuery, request.query, 'query');

  return createNodeFiles(ctx).look(id, 'files.ls', query);
};

/**
 * Describes one entry on a node.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<object>} The entry
 */
const statEntry = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const query = validate(statQuery, request.query, 'query');

  return createNodeFiles(ctx).look(id, 'files.stat', query);
};

/**
 * Fetches a file from a node into the primary's `files/nodes/` and sends it
 * to the caller.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<FastifyReply>} The file
 */
const download = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const query = validate(contentQuery, request.query, 'query');
  const files = createNodeFiles(ctx);
  const node = await files.sharingNode(id);
  const saved = await files.fetch(node.id, query);

  await audit(ctx.services, request, {
    action: 'node.files.fetch',
    target: node.id,
    data: {
      root: query.root,
      path: query.path,
      size: saved.size,
      sha256: saved.sha256,
    },
  });

  const name = query.path.split('/').at(-1) ?? 'file';

  reply.header('content-disposition', disposition(name));
  reply.header('x-vespiary-sha256', saved.sha256);
  reply.header('x-content-type-options', 'nosniff');
  reply.header('cache-control', 'no-store');
  reply.type('application/octet-stream');

  const handle = await verifiedFile(saved.path, saved.sha256);
  return reply.send(handle.createReadStream({ start: 0 }));
};

/**
 * Drops the request body into a node's inbox root as a new file, or queues
 * it for a satellite that is asleep.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<object>} The name the node gave it
 */
const upload = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const query = validate(putQuery, request.query, 'query');

  if (!Buffer.isBuffer(request.body)) {
    throw invalid('send the file as application/octet-stream');
  }

  const files = createNodeFiles(ctx);
  const node = await files.sharingNode(id);
  const staged = await files.stageBytes(request.body);
  const auth = authOf(request);
  let landed;

  try {
    landed = await files.put(
      node.id,
      { root: query.root, name: query.name, sha256: staged.sha256 },
      requesterOf(auth, auth.via)
    );
  } finally {
    await unstage(ctx, staged.sha256);
  }

  await audit(ctx.services, request, {
    action: landed.queued ? 'node.files.queue' : 'node.files.put',
    target: node.id,
    data: landed,
  });

  return landed;
};

/**
 * Narrows what the primary does with a node's shared folders.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<object>} The new policy
 */
const setPolicy = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const patch = validate(policyBody, request.body, 'body');
  const policy = await createNodeFiles(ctx).setPolicy(id, patch);

  await audit(ctx.services, request, {
    action: 'node.files.policy',
    target: id,
    data: policy,
  });

  return { policy };
};

/**
 * Admin routes for the files nodes share: what they share, listing,
 * fetching to the caller (through the primary's staging), dropping into an
 * inbox, the primary's narrowing, the drops queued for nodes that are away
 * and what waits for the person on this node. Admins act at once and every fetch and
 * drop is audited; the orchestrator goes through its MCP tools and their
 * approvals instead.
 *
 * @returns {RouteSpec<ModuleContext>[]} The routes
 */
const nodeFileRoutes = () => {
  const admin = requireAdmin();

  return [
    {
      method: 'GET',
      url: '/nodes/files',
      preHandler: admin,
      handler: listNodes,
    },
    {
      method: 'GET',
      url: '/nodes/:id/files',
      preHandler: admin,
      handler: nodeRoots,
    },
    {
      method: 'GET',
      url: '/nodes/:id/files/ls',
      preHandler: admin,
      handler: listFolder,
    },
    {
      method: 'GET',
      url: '/nodes/:id/files/stat',
      preHandler: admin,
      handler: statEntry,
    },
    {
      method: 'GET',
      url: '/nodes/:id/files/content',
      config: { sessionProof: 'view' },
      preHandler: admin,
      handler: download,
    },
    {
      method: 'PUT',
      url: '/nodes/:id/files/content',
      preHandler: admin,
      handler: upload,
    },
    {
      method: 'PATCH',
      url: '/nodes/:id/files/policy',
      preHandler: admin,
      handler: setPolicy,
    },
    ...waitingFileRoutes(admin),
  ];
};

/**
 * Mounts the file routes in their own scope, the only place that accepts a
 * raw `application/octet-stream` body, with its own size limit.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {ModuleContext} ctx - The module context
 * @param {(app: FastifyInstance, ctx: ModuleContext, routes: RouteSpec<ModuleContext>[]) => void}
 * mount - Registers route specs
 * @returns {Promise<void>}
 */
export const registerNodeFileRoutes = async (app, ctx, mount) => {
  await app.register(async scope => {
    scope.addContentTypeParser(
      'application/octet-stream',
      { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES },
      (_request, body, done) => done(null, body)
    );
    mount(scope, ctx, nodeFileRoutes());
  });
};
