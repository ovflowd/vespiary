import { z } from 'zod';

import { requireAdmin } from '#api/auth/guard.mjs';
import { MAX_ID_LENGTH, MAX_TAIL_LINES } from '#api/constants.mjs';
import { audit, mountRoutes, queryFlag, validate } from '#api/helpers.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { readTail } from '#core/fs.mjs';
import {
  currentReceipt,
  requireTerms,
  recordTerms,
} from '#integrations/terms.mjs';
import { addPoolSchema, updatePoolSchema } from '#services/runner-schemas.mjs';

import { codexLayout } from './codex/manifest.mjs';
import { CODEX_ROUTES } from './codex/routes.mjs';
import { DEFAULT_LOG_LINES, RUNNER_ACTIONS } from './constants.mjs';
import { runnerDoctor } from './doctor.mjs';
import {
  endingText,
  endsLiveWork,
  findKind,
  kindSummary,
  liveSlots,
  refuseSecret,
  requireKindEnabled,
  restarts,
  RUNNER_KINDS,
  runnerKind,
} from './kinds.mjs';
import { logFile, runnerLayout } from './manifest.mjs';
import { POOL_ACTIONS } from './pool-action.mjs';
import { removePoolAndTokens } from './remove.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   DesiredState,
 *   ProbeFn,
 *   ReconcilerDeps,
 *   RunnerPool,
 * } from './types.d.ts'
 */
/** @import { GithubDeps, GithubHostDeps } from './github/types.d.ts' */

/**
 * @typedef {ModuleContext & { probe: ProbeFn, deps: ReconcilerDeps,
 * github?: GithubDeps, host?: GithubHostDeps }} RunnersRouteContext
 */

/** @type {Record<string, DesiredState>} */
const ACTION_DESIRED = { start: 'running', stop: 'stopped', drain: 'drained' };

/**
 * How a refusal names an action that would end live work.
 *
 * @type {Record<string, string>}
 */
const ACTION_VERB = {
  start: 'restarting',
  stop: 'stopping',
  drain: 'draining',
  restart: 'restarting',
};

export const poolParams = z.strictObject({
  pool: z.string().min(1).max(MAX_ID_LENGTH),
});
const actionParams = poolParams.extend({ action: z.enum(RUNNER_ACTIONS) });
export const actionBody = z.strictObject({
  slot: z.number().int().min(1).optional(),
  force: z.boolean().default(false),
});
const secretBody = z.strictObject({ secret: z.string().min(1).max(16_384) });
export const removeQuery = z.object({ deleteSecret: queryFlag });
export const updateQuery = z.object({ force: queryFlag });
export const logsQuery = z.object({
  slot: z.coerce.number().int().min(1).optional(),
  lines: z.coerce.number().int().min(1).max(MAX_TAIL_LINES).optional(),
});

export { actionParams, secretBody };

/**
 * What a pool's options loosen, by its kind. A pool of a kind this
 * Vespiary does not know, or with options it no longer reads, still lists,
 * with none.
 *
 * @param {RunnerPool} pool - The pool
 * @returns {string[]} The warnings
 */
const poolWarnings = pool => {
  const kind = findKind(pool.kind);
  const options = kind?.options.safeParse(pool.options ?? {});

  return options?.success ? (kind?.warnings?.(options.data) ?? []) : [];
};

/**
 * A pool with its slots, for the API, what its options loosen, and whether
 * it is on the node that answers: sign-in and pairing of a Codex instance
 * run there only.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RunnerPool} pool - The pool
 * @returns {Promise<RunnerPool & { slots: unknown[], warnings: string[],
 * local: boolean, acceptance: unknown }>} The pool
 */
const withSlots = async (ctx, pool) => {
  const slots = await ctx.services.runners.listSlots(pool.id);
  const acceptance = await currentReceipt(
    ctx.services,
    {
      kind: pool.kind === 'github' ? 'github-actions' : pool.kind,
      ref: pool.id,
    },
    true
  );

  return {
    ...pool,
    acceptance,
    warnings: poolWarnings(pool),
    local: pool.nodeId === ctx.nodeId,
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
  const settings = await ctx.services.settings.get('runners');
  const withAll = [];

  for (const pool of pools) {
    const full = await withSlots(ctx, pool);

    withAll.push(full);
  }

  return {
    pools: withAll,
    kinds: Object.values(RUNNER_KINDS).map(kind => kindSummary(kind, settings)),
  };
};

/**
 * One pool with its slots, and what its kind adds to the detail (a GitHub
 * pool's recent jobs).
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The pool
 */
const getPool = async (ctx, request) => {
  const { pool } = validate(poolParams, request.params, 'params');
  const found = await ctx.services.runners.getPool(pool);
  const full = await withSlots(ctx, found);
  const details = await findKind(found.kind)?.details?.(ctx, found);

  return { ...full, ...details };
};

/**
 * A pool's new fields with what they refer to resolved by its kind (a
 * GitHub pool's git account, by label).
 *
 * @template {{ options?: Record<string, unknown> }} T
 * @param {RunnersRouteContext} ctx - The route context
 * @param {string} kind - The pool's kind
 * @param {T} input - The fields given
 * @returns {Promise<T>} The fields
 */
const resolveInput = async (ctx, kind, input) => {
  const resolve = runnerKind(kind).resolveInput;

  if (!resolve) {
    return input;
  }

  const resolved = await resolve(ctx.services, kind, input);

  return resolved;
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
  const receipt = await requireTerms(ctx.services, request, '/runners');
  const body = validate(addPoolSchema, request.body, 'body');
  const kind = runnerKind(body.kind);
  const settings = await ctx.services.settings.get('runners');

  refuseSecret(kind, body.secret);
  requireKindEnabled(kind, settings, `cannot add a ${kind.id} pool`);

  const input = await resolveInput(ctx, body.kind, body);
  return ctx.services.kv.transaction(async () => {
    const pool = await ctx.services.runners.addPool(input);

    await recordTerms(ctx.services, receipt, pool.id);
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
  });
};

/**
 * Changes a pool's size, label, MCP access or options. Shrinking a pool
 * whose kind resets the slots it drops (Codex: signs them out and forgets
 * their paired devices) needs `?force=true`; the CLI and the dashboard ask
 * first.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The pool
 */
const updatePool = async (ctx, request) => {
  const { pool } = validate(poolParams, request.params, 'params');
  const body = validate(updatePoolSchema, request.body, 'body');
  const { force } = validate(updateQuery, request.query, 'query');
  const found = await ctx.services.runners.getPool(pool);
  const kind = runnerKind(found.kind);

  if (
    kind.shrinkResets !== null &&
    body.instances !== undefined &&
    body.instances < found.instances &&
    !force
  ) {
    const live = await liveSessions(ctx, found, undefined, body.instances);

    throw conflict(
      `shrinking ${found.name} to ${body.instances} stops and resets ${kind.unit}s ${body.instances + 1} to ${found.instances}: ${kind.shrinkResets}${live > 0 ? `, and the ${kind.work}s running on ${live} of them end` : ''}`,
      { live, confirm: 'force' }
    );
  }

  const patch = await resolveInput(ctx, found.kind, body);
  return ctx.services.kv.transaction(async () => {
    const updated = await ctx.services.runners.updatePool(found.id, patch);

    await audit(ctx.services, request, {
      action: 'runner.pool.set',
      target: updated.id,
      data: body,
    });

    return withSlots(ctx, updated);
  });
};

/**
 * How many slots of a pool hold live work, by its kind: all of them, one,
 * or those above a size.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @param {RunnerPool} pool - The pool
 * @param {number | undefined} slot - The slot, if one
 * @param {number} [above] - Only slots above this number
 * @returns {Promise<number>} The live slots
 */
const liveSessions = async (ctx, pool, slot, above = 0) => {
  const slots = await ctx.services.runners.listSlots(pool.id);

  return liveSlots(pool.kind, slots, { slot, above });
};

/**
 * The refusal of an action that would end live work without `force`,
 * naming what it ends.
 *
 * @param {RunnerPool} pool - The pool
 * @param {{ action: string, slot: number | undefined, live: number }} what
 * - The action, the slot it names, and the live work it ends
 * @returns {Error} The conflict to throw
 */
const endingRefusal = (pool, { action, slot, live }) => {
  const ends = endingText(runnerKind(pool.kind), live);
  const target = slot ? `slot ${slot} of ${pool.name}` : pool.name;

  return conflict(`${ACTION_VERB[action]} ${target} ${ends}`, {
    live,
    confirm: 'force',
  });
};

/**
 * Starts, stops, restarts or drains a pool or one slot. An action that
 * would end live sessions (`endsLiveWork`) needs `force`; the CLI and the
 * dashboard ask first.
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
  const restart = restarts(pool, action);
  // A restart reaches every instance, whatever slot was named.
  const live = await liveSessions(ctx, pool, restart ? undefined : body.slot);

  if (action === 'start' || action === 'restart') {
    const settings = await ctx.services.settings.get('runners');

    requireKindEnabled(
      runnerKind(pool.kind),
      settings,
      `cannot ${action} ${pool.name}`
    );
  }

  if (action === 'restart' && body.slot) {
    throw invalid(
      'a slot runs one session and is never restarted: drain or stop it'
    );
  }

  if (endsLiveWork(pool, action) && live > 0 && !body.force) {
    throw endingRefusal(pool, {
      action,
      slot: restart ? undefined : body.slot,
      live,
    });
  }

  const change = restart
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
  const found = await ctx.services.runners.getPool(pool);

  refuseSecret(runnerKind(found.kind), secret);

  const updated = await ctx.services.runners.setSecret(found.id, secret);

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
  return ctx.services.kv.transaction(async () => {
    await removePoolAndTokens(ctx.services, found.id, {
      deleteSecret: query.deleteSecret,
    });

    await audit(ctx.services, request, {
      action: 'runner.pool.rm',
      target: found.id,
      data: { name: found.name, deleteSecret: query.deleteSecret },
    });
    reply.status(204);
  });
};

/**
 * The log of a pool's orchestrator or slot, or of a Codex instance's server
 * (the first when none is named).
 *
 * @param {{ manifest: string, codex: { manifest: string } }} settings - Where
 * the manifests are
 * @param {{ pool: RunnerPool, slot: number | undefined,
 * deps: ReconcilerDeps }} target - The pool, the slot or instance, and the
 * manifest readers
 * @returns {Promise<string>} The file
 */
const logPath = async (settings, { pool, slot, deps }) => {
  if (runnerKind(pool.kind).manifest === 'own') {
    const manifest = await deps.readCodexManifest(settings.codex.manifest);

    if (!manifest) {
      throw conflict('Codex runners are not installed on this node');
    }

    return codexLayout(manifest).log(slot ?? 1);
  }

  const manifest = await deps.readManifest(settings.manifest);

  if (!manifest) {
    throw conflict('runners are not installed on this node');
  }

  return logFile(runnerLayout(manifest), pool.kind, slot ?? null);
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
  const kind = runnerKind(found.kind);

  if (kind.slotLogsOnly && query.slot === undefined) {
    throw invalid(
      `a ${kind.id} pool has a log per ${kind.unit} only: pass <pool>/<n>`
    );
  }

  const path = await logPath(settings, {
    pool: found,
    slot: query.slot,
    deps: ctx.deps,
  });
  const tail = await readTail(path, query.lines ?? DEFAULT_LOG_LINES);

  return { lines: tail.text ? tail.text.replace(/\n$/, '').split('\n') : [] };
};

/**
 * Checks this node's runner install and pools.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @returns {Promise<unknown>} The checks
 */
const doctor = ctx =>
  runnerDoctor(ctx.services, ctx.nodeId, {
    probe: ctx.probe,
    github: ctx.github,
    host: ctx.host,
  });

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
    sensitive: POOL_ACTIONS.add,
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
    sensitive: POOL_ACTIONS.change,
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
    sensitive: POOL_ACTIONS.secret,
    handler: setSecret,
  },
  {
    method: 'GET',
    url: '/runners/:pool/logs',
    preHandler: requireAdmin(),
    handler: readLogs,
  },
  ...CODEX_ROUTES,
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
