import { randomUUID } from 'node:crypto';

import { requireAdmin, requireRead } from '#api/auth/guard.mjs';
import {
  actorOf,
  audit,
  idParams,
  mountRoutes,
  validate,
} from '#api/helpers.mjs';
import { parseAgentList } from '#cli/installers.mjs';
import { nodeOf, requireNode } from '#cluster/binding.mjs';
import { getRemoteQueue } from '#cluster/queue.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { changedTermsMessage, installVersion } from '#services/terms.mjs';
import { termsFor } from '#web/lib/terms.mjs';

import { alertAdvisories } from './advisories/alerts.mjs';
import { agentOf, busyJobs } from './apply.mjs';
import { SYSTEM_NODE_TARGET, SYSTEM_PACKAGES_TARGET } from './constants.mjs';
import { releaseParams } from './releases.mjs';
import { applyBody, checkBody, nodeParams, syncBody } from './schemas.mjs';
import {
  addRequest,
  askCheck,
  auditLateResult,
  cancelledBy,
  closeRequest,
  getReport,
  getRequest,
  markCancel,
  replaceRequest,
  saveReport,
  takeCheck,
  withNodeLock,
} from './state.mjs';
import { settleApproval, withdrawApproval } from './system-approval.mjs';
import { queueNodeRequest, queueSystemRequest } from './system-requests.mjs';
import { manualUpdateAction } from './system.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { UpdatesRunner } from './runner.mjs' */
/** @import { z } from 'zod' */
/** @import { UpdateRequest } from './types.d.ts' */

/** The core route that takes a node back into service. */
const UNDRAIN_ROUTE = '/api/v1/nodes/:id/undrain';

/**
 * Refuses update requests on a satellite: its primary holds them and hands
 * them over in the sync, which would drop one made here.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {void}
 */
const assertNotSatellite = ctx => {
  if (getRemoteQueue(ctx)) {
    throw conflict(
      "a satellite takes updates from its primary: use the primary's dashboard or CLI"
    );
  }
};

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
 * Checks an update may be asked for: confirmed, known, applicable by the
 * daemon, nothing else pending, and (for `now`) no job using the CLI.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ nodeId: string, name: string, body: any }} input - The node, its
 * name and the request body
 * @returns {Promise<{ provider: string, version: string }>} The CLI and the
 * version to install
 */
const assertApplicable = async (ctx, { nodeId, name, body }) => {
  if (body.confirm !== body.target) {
    throw invalid(`type ${body.target} to confirm the update`);
  }

  const report = await getReport(ctx.services, nodeId);
  const item = report?.items.find(entry => entry.id === body.target);

  if (!item) {
    throw notFound(
      `${body.target} is not in the last report of ${name}: check for updates first`
    );
  }

  const provider = agentOf(item.id);

  if (!item.applicable || !provider) {
    const how = manualUpdateAction(item, 'run ');

    throw conflict(
      `Vespiary does not update ${item.label} on ${name} itself${how ? `: ${how}` : ''}`,
      { command: item.command }
    );
  }

  const versions = await ctx.services.terms.versions();
  const acknowledged = installVersion(versions, provider);
  const policy = termsFor(provider);
  if (acknowledged && acknowledged !== policy.version) {
    throw conflict(changedTermsMessage(provider));
  }

  const pending = await getRequest(ctx.services, nodeId);

  if (pending) {
    throw conflict(`${name} already has an update pending (${pending.target})`);
  }

  if (body.mode === 'now') {
    const busy = await busyJobs(ctx, nodeId, provider);

    if (busy > 0) {
      throw conflict(
        `${busy} job(s) using ${provider} run on ${name}: wait for them, or use after-drain`
      );
    }
  }

  const version = body.version ?? item.latest ?? 'latest';

  // Refused here rather than at install time: `stable` is a Claude Code tag
  // only, and a version the installer rejects must never reach the node.
  parseAgentList([`${provider}@${version}`]);

  return { provider, version };
};

/**
 * Drops a request whose drain failed, so it is neither left behind
 * unaudited nor waits on a drain that never came. A member sharing the store
 * may have moved it meanwhile (its runner marks it draining), so each drop
 * compares against the request as stored. One that reached running is kept:
 * the node was drained by someone else, and its install is under way.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {UpdateRequest} pending - The request as saved
 * @returns {Promise<void>}
 */
const dropUnqueued = async (ctx, pending) => {
  /** @type {UpdateRequest | null} */
  let stored = pending;

  while (stored?.id === pending.id && stored.state !== 'running') {
    const dropped = await replaceRequest(ctx.services, stored, undefined);

    if (dropped) {
      return;
    }

    stored = await getRequest(ctx.services, pending.nodeId);
  }
};

/**
 * Checks and saves an update request, then drains the node unless it
 * already is. Runs under the node's lock, and saves only when no request is
 * stored, so two applies at once, in this process or two sharing the store,
 * never both queue one.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ nodeId: string, body: any, actor: { by: string } }} input - The
 * node, the request body and who asked
 * @returns {Promise<UpdateRequest>} The request as saved
 */
const queueRequest = async (ctx, { nodeId, body, actor }) => {
  const node = await ctx.services.nodes.get(nodeId);

  if (body.target === SYSTEM_PACKAGES_TARGET) {
    return queueSystemRequest(ctx, { node, body, actor });
  }

  if (body.target === SYSTEM_NODE_TARGET) {
    return queueNodeRequest(ctx, { node, body, actor });
  }

  const { version } = await assertApplicable(ctx, {
    nodeId,
    name: node.name,
    body,
  });
  const drained = !node.draining;

  /** @type {UpdateRequest} */
  const pending = {
    id: randomUUID(),
    nodeId,
    target: body.target,
    version,
    mode: body.mode,
    requestedBy: actor.by,
    requestedAt: ctx.clock.now(),
    drained,
    state: 'queued',
    detail: null,
  };

  // Saved before the drain, so a drain is never left with no request to
  // undo it; the runner waits for the drain all the same.
  const added = await addRequest(ctx.services, pending);

  if (!added) {
    throw conflict(`${node.name} already has an update pending`);
  }

  if (drained) {
    try {
      await ctx.services.nodes.setDraining(nodeId, true, actor);
    } catch (error) {
      await dropUnqueued(ctx, pending);

      throw error;
    }
  }

  return pending;
};

/**
 * A handler that asks a node to update an agent CLI. The node drains (unless
 * it already is), waits for jobs that use the CLI, installs and reports;
 * the request is audited here and its outcome when it is closed.
 *
 * @param {UpdatesRunner} runner - This node's runner
 * @returns {RouteSpec<ModuleContext>['handler']} The handler
 */
const applyUpdate = runner =>
  async function applyHandler(ctx, request, reply) {
    const body = validate(applyBody, request.body, 'body');

    assertNotSatellite(ctx);

    const nodeId = body.node ?? ctx.nodeId;
    const actor = actorOf(request);
    const pending = await withNodeLock(nodeId, () =>
      queueRequest(ctx, { nodeId, body, actor })
    );

    await audit(ctx.services, request, {
      action: 'updates.apply',
      target: `${nodeId}:${body.target}`,
      data: {
        version: pending.version,
        mode: body.mode,
        ...(pending.packages ? { packages: pending.packages } : {}),
        ...(pending.approval ? { approval: pending.approval.ref } : {}),
      },
    });

    if (nodeId === ctx.nodeId) {
      void runner.tick(ctx);
    }

    reply.status(202);

    return { request: pending };
  };

/**
 * Cancels a node's pending update unless it is already installing. This
 * node's own request closes at once: its runner takes the same lock. Another
 * process runs the request of another node (a satellite, or a member sharing
 * the store), and may be about to install, so that one is only marked: the
 * node stays drained until that process lets go of the request (closed as
 * cancelled) or reports the install it had started (closed as applied). A
 * system upgrade still waiting for its approval is on no node yet, so it
 * closes at once wherever it is for; its approval is withdrawn.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<{ cancelling: true } | void>} Whether the cancel waits on
 * the node
 */
const cancelUpdate = async (ctx, request, reply) => {
  const { id } = validate(nodeParams, request.params, 'params');

  assertNotSatellite(ctx);

  const by = actorOf(request).by;
  const local = id === ctx.nodeId;

  const pending = await withNodeLock(id, async () => {
    const current = await getRequest(ctx.services, id);

    if (!current) {
      throw notFound(`no update is pending on node ${id}`);
    }

    if (current.state === 'running') {
      throw conflict('the update is already installing; wait for it to finish');
    }

    let closed = false;

    // No node holds a request that waits for its approval yet.
    if (local || current.state === 'approval') {
      closed = await closeRequest(ctx.services, current, null, by);
    }

    if (!closed) {
      await markCancel(ctx.services, current, by);
    }

    await withdrawApproval(ctx, current, by);

    return { current, closed };
  });

  if (pending.closed) {
    reply.status(204);

    return;
  }

  // Audited now: the request may still close as applied, if the node had
  // started installing, or never, if the node does not come back.
  await audit(ctx.services, request, {
    action: 'updates.cancel.request',
    target: `${id}:${pending.current.target}`,
    data: { requestId: pending.current.id, version: pending.current.version },
  });
  reply.status(202);

  return { cancelling: true };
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
    await closeRequest(ctx.services, pending, null, by);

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
 * @returns {Promise<{ request: UpdateRequest | null, check: boolean }>} What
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

  return { request: pending, check };
};

/**
 * Refuses to undrain a node while an update is pending or running on it.
 * The node runs an update only while drained, and an undrain in the middle
 * would let the primary lease it jobs that use the CLI being replaced. The
 * request takes the node back into service when it closes; cancel it to do
 * so sooner.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - Any request in the /api/v1 scope
 * @returns {Promise<void>}
 */
const guardUndrain = async (ctx, request) => {
  if (request.method !== 'POST' || request.routeOptions.url !== UNDRAIN_ROUTE) {
    return;
  }

  // The route's own admin check runs after this hook: run it first, so no
  // one else learns of the update from the answer.
  await requireAdmin()(request);

  const { id } = validate(idParams, request.params, 'params');
  const pending = await getRequest(ctx.services, id);

  // One that waits for its approval has not drained the node yet.
  if (pending && pending.state !== 'approval') {
    throw conflict(
      `an update of ${pending.target} is pending on node ${id}: the node takes jobs again once it finishes, or cancel it (vespiary updates cancel --node ${id})`,
      { requestId: pending.id }
    );
  }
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
      method: 'GET',
      url: '/updates',
      preHandler: requireRead(),
      handler: listUpdates,
    },
    {
      method: 'GET',
      url: '/updates/releases/:component',
      preHandler: requireRead(),
      handler:
        /** Read one allowlisted feed.
         * @param _ctx - Module context
         * @param request - Selected component */ async (_ctx, request) => {
          const { component } = validate(
            releaseParams,
            request.params,
            'params'
          );
          const releases = await runner.releases(component);
          return { releases };
        },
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
