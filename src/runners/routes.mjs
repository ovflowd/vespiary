import { z } from 'zod';

import { requireAdmin } from '#api/auth/guard.mjs';
import { MAX_ID_LENGTH, MAX_TAIL_LINES } from '#api/constants.mjs';
import { audit, mountRoutes, queryFlag, validate } from '#api/helpers.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { readTail } from '#core/fs.mjs';
import { addPoolSchema, updatePoolSchema } from '#services/runners.mjs';

import { DEFAULT_LOG_LINES, RUNNER_ACTIONS } from './constants.mjs';
import { runnerDoctor } from './doctor.mjs';
import { RUNNER_KINDS } from './kinds.mjs';
import { logFile, readManifest, runnerLayout } from './manifest.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { DesiredState, ProbeFn, RunnerPool } from './types.d.ts' */

/** @typedef {ModuleContext & { probe: ProbeFn }} RunnersRouteContext */

/** @type {Record<string, DesiredState>} */
const ACTION_DESIRED = { start: 'running', stop: 'stopped', drain: 'drained' };

const poolParams = z.strictObject({
  pool: z.string().min(1).max(MAX_ID_LENGTH),
});
const actionParams = poolParams.extend({ action: z.enum(RUNNER_ACTIONS) });
const actionBody = z.strictObject({
  slot: z.number().int().min(1).optional(),
  force: z.boolean().default(false),
});
const secretBody = z.strictObject({ secret: z.string().min(1).max(16_384) });
const removeQuery = z.object({ deleteSecret: queryFlag });
const logsQuery = z.object({
  slot: z.coerce.number().int().min(1).optional(),
  lines: z.coerce.number().int().min(1).max(MAX_TAIL_LINES).optional(),
});

/**
 * A pool with its slots, for the API.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RunnerPool} pool - The pool
 * @returns {Promise<RunnerPool & { slots: unknown[] }>} The pool
 */
const withSlots = async (ctx, pool) => {
  const slots = await ctx.services.runners.listSlots(pool.id);

  return {
    ...pool,
    slots: slots.map(({ tokenId: _tokenId, ...slot }) => slot),
  };
};

/**
 * Lists every pool with its slots, and the kinds that can be added.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @returns {Promise<unknown>} The pools and kinds
 */
const listPools = async ctx => {
  const pools = await ctx.services.runners.listPools();
  const withAll = [];

  for (const pool of pools) {
    const full = await withSlots(ctx, pool);

    withAll.push(full);
  }

  return {
    pools: withAll,
    kinds: Object.values(RUNNER_KINDS).map(kind => ({
      id: kind.id,
      title: kind.title,
      experimental: kind.experimental,
      minVersion: kind.minVersion,
    })),
  };
};

/**
 * One pool with its slots.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The pool
 */
const getPool = async (ctx, request) => {
  const { pool } = validate(poolParams, request.params, 'params');
  const found = await ctx.services.runners.getPool(pool);

  return withSlots(ctx, found);
};

/**
 * Adds a pool, stopped until started.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The pool (201)
 */
const addPool = async (ctx, request, reply) => {
  const body = validate(addPoolSchema, request.body, 'body');
  const pool = await ctx.services.runners.addPool(body);

  await audit(ctx.services, request, {
    action: 'runner.pool.add',
    target: pool.id,
    data: {
      name: pool.name,
      kind: pool.kind,
      node: pool.nodeId,
      instances: pool.instances,
      secret: Boolean(body.secret),
    },
  });
  reply.status(201);

  return withSlots(ctx, pool);
};

/**
 * Changes a pool's size, label, MCP access or options.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The pool
 */
const updatePool = async (ctx, request) => {
  const { pool } = validate(poolParams, request.params, 'params');
  const body = validate(updatePoolSchema, request.body, 'body');
  const updated = await ctx.services.runners.updatePool(pool, body);

  await audit(ctx.services, request, {
    action: 'runner.pool.set',
    target: updated.id,
    data: body,
  });

  return withSlots(ctx, updated);
};

/**
 * How many live sessions an action would end: a stop of the pool or of a
 * slot ends them; drain and restart never do, since sessions run in their
 * own units.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @param {RunnerPool} pool - The pool
 * @param {number | undefined} slot - The slot, if one
 * @returns {Promise<number>} The sessions it would end
 */
const liveSessions = async (ctx, pool, slot) => {
  const slots = await ctx.services.runners.listSlots(pool.id);
  const live = slots.filter(
    item =>
      (slot === undefined || item.n === slot) &&
      ['busy', 'starting', 'stopping'].includes(item.status.state)
  );

  return live.length;
};

/**
 * Starts, stops, restarts or drains a pool or one slot. A stop that would
 * end live sessions needs `force`; the CLI and the dashboard ask first.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The pool (202: the node acts within a tick)
 */
const act = async (ctx, request, reply) => {
  const { pool: name, action } = validate(
    actionParams,
    request.params,
    'params'
  );
  const body = validate(actionBody, request.body, 'body');
  const pool = await ctx.services.runners.getPool(name);
  const live = await liveSessions(ctx, pool, body.slot);

  if (action === 'stop' && live > 0 && !body.force) {
    throw conflict(
      `stopping ${body.slot ? `slot ${body.slot} of ` : ''}${pool.name} ends ${live} live session(s); uncommitted work in them is lost`,
      { live, confirm: 'force' }
    );
  }

  if (action === 'restart' && body.slot) {
    throw invalid(
      'a slot runs one session and is never restarted: drain or stop it'
    );
  }

  const change =
    action === 'restart' ||
    (action === 'start' && pool.status.state === 'failed')
      ? { restart: true }
      : { desired: ACTION_DESIRED[action], slot: body.slot ?? null };
  const updated = await ctx.services.runners.setDesired(pool.id, change);

  await audit(ctx.services, request, {
    action: `runner.${action}`,
    target: pool.id,
    data: { slot: body.slot ?? null, force: body.force, live },
  });
  reply.status(202);

  return withSlots(ctx, updated);
};

/**
 * Replaces a pool's environment secret. The value never comes back.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The pool
 */
const setSecret = async (ctx, request) => {
  const { pool } = validate(poolParams, request.params, 'params');
  const { secret } = validate(secretBody, request.body, 'body');
  const updated = await ctx.services.runners.setSecret(pool, secret);

  await audit(ctx.services, request, {
    action: 'runner.secret.set',
    target: updated.id,
    data: { version: updated.secretVersion },
  });

  return withSlots(ctx, updated);
};

/**
 * Deletes a stopped pool and revokes its slots' MCP tokens.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const removePool = async (ctx, request, reply) => {
  const { pool } = validate(poolParams, request.params, 'params');
  const query = validate(removeQuery, request.query, 'query');
  const found = await ctx.services.runners.getPool(pool);
  const { tokenScopes } = await ctx.services.runners.removePool(found.id, {
    deleteSecret: query.deleteSecret,
  });

  for (const scope of tokenScopes) {
    await ctx.services.tokens.revokeScope(scope);
  }

  await audit(ctx.services, request, {
    action: 'runner.pool.rm',
    target: found.id,
    data: { name: found.name, deleteSecret: query.deleteSecret },
  });
  reply.status(204);
};

/**
 * The end of the orchestrator's or a slot's log. Logs live on the pool's
 * node, so another node refuses.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ lines: string[] }>} The lines
 */
const readLogs = async (ctx, request) => {
  const { pool } = validate(poolParams, request.params, 'params');
  const query = validate(logsQuery, request.query, 'query');
  const found = await ctx.services.runners.getPool(pool);

  if (found.nodeId !== ctx.nodeId) {
    throw conflict(
      `the logs of ${found.name} are on node ${found.nodeId}; ask that node's daemon`
    );
  }

  const settings = await ctx.services.settings.get('runners');
  const manifest = await readManifest(settings.manifest);

  if (!manifest) {
    throw conflict('runners are not installed on this node');
  }

  const tail = await readTail(
    logFile(runnerLayout(manifest), found.kind, query.slot ?? null),
    query.lines ?? DEFAULT_LOG_LINES
  );

  return { lines: tail.text ? tail.text.replace(/\n$/, '').split('\n') : [] };
};

/**
 * Checks this node's runner install and pools.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @returns {Promise<unknown>} The checks
 */
const doctor = ctx =>
  runnerDoctor(ctx.services, ctx.nodeId, { probe: ctx.probe });

/** @type {RouteSpec<RunnersRouteContext>[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/runners',
    preHandler: requireAdmin(),
    handler: listPools,
  },
  {
    method: 'GET',
    url: '/runners/doctor',
    preHandler: requireAdmin(),
    handler: doctor,
  },
  {
    method: 'POST',
    url: '/runners',
    preHandler: requireAdmin(),
    handler: addPool,
  },
  {
    method: 'GET',
    url: '/runners/:pool',
    preHandler: requireAdmin(),
    handler: getPool,
  },
  {
    method: 'PATCH',
    url: '/runners/:pool',
    preHandler: requireAdmin(),
    handler: updatePool,
  },
  {
    method: 'DELETE',
    url: '/runners/:pool',
    preHandler: requireAdmin(),
    handler: removePool,
  },
  {
    method: 'PUT',
    url: '/runners/:pool/secret',
    preHandler: requireAdmin(),
    handler: setSecret,
  },
  {
    method: 'GET',
    url: '/runners/:pool/logs',
    preHandler: requireAdmin(),
    handler: readLogs,
  },
  {
    method: 'POST',
    url: '/runners/:pool/:action',
    preHandler: requireAdmin(),
    handler: act,
  },
];

/**
 * The admin API of remote runners, under /api/v1/runners.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RunnersRouteContext} ctx - The module context and the probe
 * @returns {Promise<void>}
 */
export const registerRunnerRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
