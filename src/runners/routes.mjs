import { z } from 'zod';

import { requireAdmin } from '#api/auth/guard.mjs';
import { MAX_ID_LENGTH, MAX_TAIL_LINES } from '#api/constants.mjs';
import { audit, mountRoutes, queryFlag, validate } from '#api/helpers.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { readTail } from '#core/fs.mjs';
import { addPoolSchema, updatePoolSchema } from '#services/runners.mjs';

import { codexLayout } from './codex/manifest.mjs';
import {
  CODEX_ROUTES,
  refuseCodexSecret,
  requireCodexEnabled,
} from './codex/routes.mjs';
import { DEFAULT_LOG_LINES, RUNNER_ACTIONS } from './constants.mjs';
import { runnerDoctor } from './doctor.mjs';
import { KV_JOBS_PREFIX } from './github/constants.mjs';
import { withAccount } from './github/credential.mjs';
import { optionWarnings } from './github/options.mjs';
import { kindOptions, RUNNER_KINDS } from './kinds.mjs';
import { logFile, runnerLayout } from './manifest.mjs';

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
/** @import { GithubDeps, GithubHostDeps, GithubOptions } from './github/types.d.ts' */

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
const updateQuery = z.object({ force: queryFlag });
const logsQuery = z.object({
  slot: z.coerce.number().int().min(1).optional(),
  lines: z.coerce.number().int().min(1).max(MAX_TAIL_LINES).optional(),
});

/**
 * A pool with its slots, for the API, what its options loosen, and whether
 * it is on the node that answers: sign-in and pairing of a Codex instance
 * run there only.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RunnerPool} pool - The pool
 * @returns {Promise<RunnerPool & { slots: unknown[], warnings: string[],
 * local: boolean }>} The pool
 */
const withSlots = async (ctx, pool) => {
  const slots = await ctx.services.runners.listSlots(pool.id);
  const warnings =
    pool.kind === 'github'
      ? optionWarnings(
          /** @type {GithubOptions} */ (kindOptions(pool.kind, pool.options))
        )
      : [];

  return {
    ...pool,
    warnings,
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
    kinds: Object.values(RUNNER_KINDS).map(kind => ({
      id: kind.id,
      title: kind.title,
      experimental: kind.experimental,
      shape: kind.shape,
      enabled: kind.id !== 'codex' || settings.codex.enabled,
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
  const full = await withSlots(ctx, found);

  if (found.kind !== 'github') {
    return full;
  }

  const jobs = await ctx.services.kv.get(
    'runners',
    `${KV_JOBS_PREFIX}${found.id}`
  );

  return { ...full, jobs: Array.isArray(jobs) ? jobs : [] };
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

  refuseCodexSecret(body.kind, body.secret);
  await requireCodexEnabled(ctx, body.kind, 'cannot add a Codex pool');

  const input = await withAccount(ctx.services, body.kind, body);
  const pool = await ctx.services.runners.addPool(input);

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
 * Changes a pool's size, label, MCP access or options. Shrinking a Codex
 * pool stops the instances it drops and resets them, which signs them out
 * and forgets their paired devices, so it needs `?force=true`; the CLI
 * and the dashboard ask first.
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

  if (
    found.kind === 'codex' &&
    body.instances !== undefined &&
    body.instances < found.instances &&
    !force
  ) {
    const live = await liveSessions(ctx, found, undefined, body.instances);

    throw conflict(
      `shrinking ${found.name} to ${body.instances} stops and resets instances ${body.instances + 1} to ${found.instances}: their ChatGPT login, paired devices and files are deleted${live > 0 ? `, and Codex turns running on ${live} of them end` : ''}`,
      { live, confirm: 'force' }
    );
  }

  const patch = await withAccount(ctx.services, found.kind, body);
  const updated = await ctx.services.runners.updatePool(found.id, patch);

  await audit(ctx.services, request, {
    action: 'runner.pool.set',
    target: updated.id,
    data: body,
  });

  return withSlots(ctx, updated);
};

/**
 * How many live sessions a pool, a slot, or the slots above a size hold.
 * A Codex instance counts while its server runs, since it may be in the
 * middle of turns at any time.
 *
 * @param {RunnersRouteContext} ctx - The route context
 * @param {RunnerPool} pool - The pool
 * @param {number | undefined} slot - The slot, if one
 * @param {number} [above] - Only slots above this number
 * @returns {Promise<number>} The live sessions
 */
const liveSessions = async (ctx, pool, slot, above = 0) => {
  const slots = await ctx.services.runners.listSlots(pool.id);
  // A running Codex instance may be in the middle of turns at any time.
  const states =
    pool.kind === 'codex'
      ? ['busy', 'starting', 'stopping', 'running', 'degraded']
      : ['busy', 'starting', 'stopping'];
  const live = slots.filter(
    item =>
      (slot === undefined || item.n === slot) &&
      item.n > above &&
      states.includes(item.status.state)
  );

  return live.length;
};

/**
 * Whether an action ends what is running. A stop always does. For Claude
 * pools nothing else does: sessions run in units of their own. A Codex
 * instance's turns run inside its server, so a drain (which stops it), a
 * restart, and a start of a failed pool (which restarts every instance)
 * end them too: the app-server lets them finish for up to five minutes,
 * the foreground mode ends them at once.
 *
 * @param {RunnerPool} pool - The pool
 * @param {string} action - The action
 * @returns {boolean} Whether it ends live work
 */
export const endsLiveWork = (pool, action) => {
  if (action === 'stop') {
    return true;
  }

  if (pool.kind !== 'codex') {
    return false;
  }

  return (
    action === 'drain' ||
    action === 'restart' ||
    (action === 'start' && pool.status.state === 'failed')
  );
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
  const ends =
    {
      codex: `ends the Codex turns of ${live} running instance(s): the app-server lets them finish for up to 5 minutes, the foreground mode ends them at once`,
      github: `cancels ${live} running workflow job(s); GitHub marks them cancelled`,
    }[pool.kind] ??
    `ends ${live} live session(s); uncommitted work in them is lost`;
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
  const restart =
    action === 'restart' ||
    (action === 'start' && pool.status.state === 'failed');
  // A restart reaches every instance, whatever slot was named.
  const live = await liveSessions(ctx, pool, restart ? undefined : body.slot);

  if (action === 'start' || action === 'restart') {
    await requireCodexEnabled(ctx, pool.kind, `cannot ${action} ${pool.name}`);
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

  refuseCodexSecret(found.kind, secret);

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
  if (pool.kind === 'codex') {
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
  if (found.kind === 'github' && query.slot === undefined) {
    throw invalid(
      'a GitHub Actions pool has a log per slot: pass <pool>/<slot>'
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
