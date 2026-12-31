import { randomUUID } from 'node:crypto';

import { audit } from '#api/audit.mjs';
import { actorOf } from '#api/auth/caller.mjs';
import { validate } from '#api/validation.mjs';
import { getRemoteQueue } from '#cluster/queue.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { parseAgentList } from '#providers/install-plan.mjs';

import { agentOf, busyJobs } from './apply.mjs';
import { SYSTEM_NODE_TARGET, SYSTEM_PACKAGES_TARGET } from './constants.mjs';
import { guardRollout } from './rollout/index.mjs';
import { applyBody, nodeParams } from './schemas.mjs';
import {
  addRequest,
  closeRequest,
  getReport,
  getRequest,
  markCancel,
  replaceRequest,
  withNodeLock,
} from './state.mjs';
import { withdrawApproval } from './system-approval.mjs';
import { queueNodeRequest, queueSystemRequest } from './system-requests.mjs';
import { manualUpdateAction } from './system.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { UpdatesRunner } from './runner.mjs' */
/** @import { UpdateRequest } from './types.d.ts' */

/**
 * Refuses update requests on a satellite: its primary holds them and hands
 * them over in the sync, which would drop one made here.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {void}
 */
export const assertNotSatellite = ctx => {
  if (getRemoteQueue(ctx)) {
    throw conflict(
      "a satellite takes updates from its primary: use the primary's dashboard or CLI"
    );
  }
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

  await ctx.services.terms.defer();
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
  await guardRollout(ctx, nodeId);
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
export const applyUpdate = runner =>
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
export const cancelUpdate = async (ctx, request, reply) => {
  const { id } = validate(nodeParams, request.params, 'params');

  assertNotSatellite(ctx);

  const { by, personId, tokenId } = actorOf(request);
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
      closed = await closeRequest(ctx.services, current, null, {
        actor: by,
        actorPersonId: personId,
        tokenId,
      });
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
