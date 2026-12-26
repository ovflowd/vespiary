import { actorOf } from '#api/auth/caller.mjs';
import { requireAdmin, requireRead } from '#api/auth/guard.mjs';
import { mountRoutes } from '#api/mount-routes.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { nodeOf, requireNode } from '#cluster/binding.mjs';

import { alertAdvisories } from './advisories/alerts.mjs';
import { releaseParams } from './releases.mjs';
import {
  applyUpdate,
  cancelUpdate,
  assertNotSatellite,
} from './request-routes.mjs';
import { assertMayUndrain, control, exchange } from './rollout/index.mjs';
import { rolloutBody } from './rollout/plan.mjs';
import { checkBody, syncBody } from './schemas.mjs';
import { appliesUpdate, startsRollout } from './sensitive-actions.mjs';
import {
  askCheck,
  auditLateResult,
  cancelledBy,
  closeRequest,
  getReport,
  getRequest,
  replaceRequest,
  saveReport,
  takeCheck,
  withNodeLock,
} from './state.mjs';
import { settleApproval } from './system-approval.mjs';

/** @import { Plan } from './rollout/plan.mjs' */
/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { UpdatesRunner } from './runner.mjs' */
/** @import { z } from 'zod' */
/** @import { UpdateRequest } from './types.d.ts' */

/** The core route that takes a node back into service. */
const UNDRAIN_ROUTE = '/api/v1/nodes/:id/undrain';

/**
 * A pending request as handed out, marked when the owner cancelled it and
 * the node running it has yet to let go.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {UpdateRequest | null} pending - The request
 * @returns {Promise<UpdateRequest | null>} The request, marked
 */
const withCancelling = async (ctx, pending) => {
  if (!pending) {
    return null;
  }

  const by = await cancelledBy(ctx.services, pending);

  return { ...pending, cancelling: by !== null };
};

/**
 * Every node with its last report and pending request.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<{ nodes: unknown[] }>} The nodes
 */
const listUpdates = async ctx => {
  const nodes = await ctx.services.nodes.list();
  const rows = [];

  for (const node of nodes) {
    const report = await getReport(ctx.services, node.id);
    const pending = await getRequest(ctx.services, node.id);
    const request = await withCancelling(ctx, pending);

    rows.push({
      id: node.id,
      name: node.name,
      role: node.role,
      version: node.version,
      draining: node.draining,
      lastSeenAt: node.lastSeenAt,
      self: node.id === ctx.nodeId,
      report,
      request,
    });
  }

  return { nodes: rows };
};

/**
 * A handler that checks this node now, or asks another node to check on its
 * next round.
 *
 * @param {UpdatesRunner} runner - This node's runner
 * @returns {RouteSpec<ModuleContext>['handler']} The handler
 */
const checkUpdates = runner =>
  async function checkHandler(ctx, request, reply) {
    const body = validate(checkBody, request.body, 'body');
    const nodeId = body.node ?? ctx.nodeId;

    if (nodeId === ctx.nodeId) {
      const report = await runner.scan(ctx, true);

      return { queued: false, report };
    }

    // Only the primary hands other nodes their checks: one asked here would
    // sit in this satellite's store for no one.
    assertNotSatellite(ctx);
    await ctx.services.nodes.get(nodeId);
    await askCheck(ctx.services, nodeId, ctx.clock.now());
    reply.status(202);

    return { queued: true, report: null };
  };

/**
 * The primary's side of a pending request a satellite reported no outcome
 * for: closed when the owner cancelled it and the satellite no longer holds
 * it, else mirrored from what the satellite says and handed back, marked
 * when cancelled.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {UpdateRequest} pending - The request
 * @param {z.infer<typeof syncBody>['request']} held - What the satellite
 * holds
 * @returns {Promise<UpdateRequest | null>} The request still pending
 */
const followRequest = async (ctx, pending, held) => {
  if (pending.state === 'approval') {
    const settled = await settleApproval(ctx, pending);

    return settled?.state === 'approval' ? null : settled;
  }

  const holds = held?.id === pending.id;
  const by = await cancelledBy(ctx.services, pending);

  if (by && !holds) {
    await closeRequest(ctx.services, pending, null, { actor: by });

    return null;
  }

  const mirrored = holds
    ? { ...pending, state: held.state, detail: held.detail ?? null }
    : pending;

  if (holds) {
    await replaceRequest(ctx.services, pending, mirrored);
  }

  return by ? { ...mirrored, cancelling: true } : mirrored;
};

/**
 * Closes the request whose outcome a satellite's sync carries, or the one
 * the owner cancelled once the satellite no longer holds it, or mirrors the
 * state of the one it works on. An outcome for a request no longer pending
 * is audited once. Runs under the node's lock, so a cancel that landed
 * meanwhile is not written back.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ nodeId: string, body: z.infer<typeof syncBody>, seen: string | null }}
 * input - The satellite, its sync and the outcome its last sync carried
 * @returns {Promise<UpdateRequest | null>} The request still pending
 */
const mirrorRequest = async (ctx, { nodeId, body, seen }) => {
  const pending = await getRequest(ctx.services, nodeId);
  const last = body.report?.last;

  if (pending && last?.requestId === pending.id) {
    await closeRequest(ctx.services, pending, last);

    return null;
  }

  if (last && last.requestId !== seen) {
    await auditLateResult(ctx.services, nodeId, last);
  }

  return pending ? followRequest(ctx, pending, body.request) : null;
};

/**
 * A satellite's sync: stores its report, closes the request whose outcome
 * it carries or that was cancelled and let go, mirrors the state of the one
 * it works on, and hands it the pending request and whether to check now.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ request: UpdateRequest | null, check: boolean, rollout?:unknown }>} What
 * the satellite should do
 */
const syncUpdates = async (ctx, request) => {
  const body = validate(syncBody, request.body, 'body');
  const nodeId = await nodeOf(ctx.services, request);

  const previous = await getReport(ctx.services, nodeId);
  const seen = previous?.last?.requestId ?? null;

  if (body.report) {
    const report = { ...body.report, nodeId };

    await saveReport(ctx.services, report);
    await alertAdvisories(ctx, report);
  }

  const pending = await withNodeLock(nodeId, () =>
    mirrorRequest(ctx, { nodeId, body, seen })
  );
  const check = await takeCheck(ctx.services, nodeId);

  if (body.rollout) {
    const rollout = await exchange(ctx, nodeId, body.rollout);
    return { request: pending, check, rollout };
  }
  return { request: pending, check };
};

/**
 * Refuses to undrain a node while an update is pending or running on it.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - Any request in the /api/v1 scope
 * @returns {Promise<void>}
 */
const guardUndrain = async (ctx, request) => {
  if (request.method !== 'POST' || request.routeOptions.url !== UNDRAIN_ROUTE) {
    return;
  }

  const { id } = validate(idParams, request.params, 'params');
  await assertMayUndrain(ctx, id);
};

/**
 * Reads one allowlisted release feed.
 * @param {UpdatesRunner} runner - This node's runner
 * @returns {(ctx: ModuleContext, request: FastifyRequest) => Promise<object>} Handler
 */
const listReleases = runner => async (_ctx, request) => {
  const { component } = validate(releaseParams, request.params, 'params');
  const releases = await runner.releases(component);

  return { releases };
};

/**
 * The updates routes: the per-node overview, checks, applying and
 * cancelling, and the satellites' sync, and the guard on undraining a node
 * an update runs on.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {ModuleContext} ctx - The module context
 * @param {UpdatesRunner} runner - This node's runner
 * @returns {void}
 */
export const registerUpdatesRoutes = (app, ctx, runner) => {
  /** @type {RouteSpec<ModuleContext>[]} */
  const routes = [
    {
      method: 'POST',
      url: '/updates/cluster',
      preHandler: requireAdmin(),
      sensitive: { lines: ['updates'], action: startsRollout },
      /**
       * Controls the primary's rollout.
       * @param {ModuleContext} context - Primary
       * @param {FastifyRequest} request - Control
       * @returns {Promise<Plan>}
       * The plan returned after applying the requested action.
       */
      handler: async (context, request) => {
        assertNotSatellite(context);
        const input = validate(rolloutBody, request.body, 'body');
        const { by, personId, tokenId } = actorOf(request);
        const behind = { actorPersonId: personId, tokenId };
        return control(context, { ...input, behind }, by);
      },
    },
    {
      method: 'GET',
      url: '/updates',
      preHandler: requireRead(),
      handler: listUpdates,
    },
    {
      method: 'GET',
      url: '/updates/releases/:component',
      preHandler: requireRead(),
      handler: listReleases(runner),
    },
    {
      method: 'POST',
      url: '/updates/check',
      preHandler: requireAdmin(),
      handler: checkUpdates(runner),
    },
    {
      method: 'POST',
      url: '/updates/apply',
      preHandler: requireAdmin(),
      sensitive: { lines: ['updates'], action: appliesUpdate },
      handler: applyUpdate(runner),
    },
    {
      method: 'DELETE',
      url: '/updates/requests/:id',
      preHandler: requireAdmin(),
      handler: cancelUpdate,
    },
    {
      method: 'POST',
      url: '/cluster/updates',
      preHandler: requireNode(ctx.config),
      handler: syncUpdates,
    },
  ];

  mountRoutes(app, ctx, routes);
  // A hook on the shared /api/v1 scope, since the nodes routes are core's.
  app.addHook('preHandler', request => guardUndrain(ctx, request));
};
