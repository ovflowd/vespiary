import { startOfUtcDay } from '#core/clock.mjs';
import { VERSION } from '#core/version.mjs';
import { isTrusted } from '#messaging/model.mjs';
import { webChatOn } from '#messaging/web-chat.mjs';
import { loopDelays } from '#metrics/event-loop.mjs';
import { identityOf, orchestratorSpecs } from '#orchestrator/instances.mjs';
import { USAGE_LIMITED_KV } from '#services/constants.mjs';
import { isChecksProposal, isDecision } from '#services/decision-input.mjs';
import {
  notificationChange,
  notificationQuery,
  notifications,
} from '#services/notifications.mjs';

import { requireRead } from '../auth/guard.mjs';
import { isPersonToken, principalOf } from '../auth/rights.mjs';
import { readScope, requestPosterOf } from '../auth/scope.mjs';
import { authOf, mountRoutes } from '../helpers.mjs';
import { followupScope } from './followups.mjs';
import { inbox } from './notifications.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

/**
 * This node as the status shows it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {{ draining: boolean, capabilities: string[] } | undefined} self
 * - This node's row, if any
 * @returns {Record<string, unknown>} The node summary
 */
const nodeSummary = (ctx, self) => ({
  id: ctx.nodeId,
  name: ctx.config.cluster.nodeName,
  mode: ctx.config.cluster.mode,
  version: VERSION,
  leader: ctx.isLeader(),
  leaderEpoch: ctx.leaderEpoch(),
  draining: self?.draining ?? false,
  capabilities: self?.capabilities ?? ['agents'],
});

/**
 * Every node as the status lists it.
 *
 * @param {Awaited<ReturnType<RouteContext['services']['nodes']['list']>>} nodes
 * - The node rows
 * @returns {Record<string, unknown>} The totals and the list
 */
const nodesSummary = nodes => ({
  total: nodes.length,
  draining: nodes.filter(node => node.draining).length,
  list: nodes.map(node => ({
    id: node.id,
    name: node.name,
    role: node.role,
    draining: node.draining,
    capabilities: node.capabilities,
    lastSeenAt: node.lastSeenAt,
    version: node.version,
  })),
});

/**
 * What of the orchestrator's state a caller limited to some projects reads:
 * its state and session, not why it failed or stopped, which may name any
 * project.
 */
const PLAIN_STATE = new Set([
  'state',
  'previous',
  'orchestratorId',
  'nodeId',
  'provider',
  'model',
  'effort',
  'mode',
  'accountId',
]);

/**
 * An orchestrator state's data as a caller reads it.
 *
 * @param {Record<string, unknown>} data - The state event's data
 * @param {boolean} limited - Whether the caller is limited to some projects
 * @returns {Record<string, unknown>} The data
 */
const stateData = (data, limited) =>
  limited
    ? Object.fromEntries(
        Object.entries(data).filter(([key]) => PLAIN_STATE.has(key))
      )
    : data;

/**
 * Every configured orchestrator's newest state, so a failure of one is seen
 * without it standing in for the others; a caller limited to some projects
 * is not told why.
 *
 * @param {RouteContext['services']} services - Settings and the event log
 * @param {boolean} limited - Whether the caller is limited to some projects
 * @returns {Promise<Record<string, unknown>[]>} One entry per orchestrator,
 * `main` first
 */
const fleetSummary = async (services, limited) => {
  const section = await services.settings.get('orchestrator');
  const fleet = [];
  for (const spec of orchestratorSpecs(section)) {
    const event = await services.eventsLog.orchestratorState(spec.id);
    fleet.push({
      id: spec.id,
      enabled: spec.enabled,
      state: event ? String(event.data.state ?? 'unknown') : 'unknown',
      at: event?.at ?? null,
      error: limited ? null : (event?.data.error ?? null),
      reason: limited ? null : (event?.data.reason ?? null),
    });
  }

  return fleet;
};

/**
 * The store's driver and the files it holds, the daemon's event loop delay,
 * and the dashboard chat for this caller: whether it is on, and whether their
 * person may attach files.
 *
 * @param {RouteContext} ctx - The route context
 * @param {ReturnType<typeof authOf>} auth - The caller
 * @param {string[]|null} projectIds - Visible projects
 * @returns {Promise<Record<string, unknown>>} The `store`, `eventLoop`
 * and `chat` fields
 */
const storeAndChat = async (ctx, auth, projectIds) => {
  const redMain = await ctx.services.ci.red(projectIds);
  const files = await ctx.services.health.files();
  const messaging = await ctx.services.settings.get('messaging');

  return {
    redMain,
    store: { driver: ctx.config.store.driver, files },
    eventLoop: loopDelays.get(ctx.services) ?? null,
    chat: {
      enabled: webChatOn(messaging),
      files: isTrusted(principalOf(auth)),
    },
  };
};

/** @param {RouteContext['services']} services - Core services
 * @param {string|undefined} personId - Restricted poster
 * @param {boolean} admin - Whether the caller can answer human requests
 * @param {string|undefined} viewerId - The caller, who owes no reply to themselves
 */
const requestStatus = async (services, personId, admin, viewerId) => {
  const stale = await services.requests.countStale(personId);
  const openRequests = await services.requests.countOpen({ personId });
  const human = await services.requests.count({
    group: 'human',
    personId,
    exceptPersonId: viewerId,
  });
  const waitingForHuman = admin ? human : 0;
  const behind = await services.requests.countBehind(personId);
  const waiting = await services.requests.count({ group: 'waiting', personId });
  return { open: openRequests, waiting, waitingForHuman, stale, behind };
};

/**
 * @param {RouteContext['services']} services - Core services
 * @param {boolean} limited - Caller has project-limited visibility
 */
const orchestratorSummary = async (services, limited) => {
  const orchestrator = await services.eventsLog.orchestratorState();
  const usageLimited = await services.kv.get(
    USAGE_LIMITED_KV.namespace,
    USAGE_LIMITED_KV.key
  );
  const windows = await services.usageWindows.ofOrchestrator(
    orchestrator?.data
  );
  return {
    ...(orchestrator
      ? {
          ...stateData(orchestrator.data, limited),
          at: orchestrator.at,
          nodeId: orchestrator.nodeId,
        }
      : {
          state: 'unknown',
          at: null,
          nodeId: null,
          provider: null,
          model: null,
          mode: null,
        }),
    usageLimited: usageLimited ?? null,
    usageWindows: windows?.windows ?? [],
  };
};

/** @param {RouteContext} ctx - Daemon
 * @param {string[] | null} projectIds - Visible projects
 * @param {boolean} admin - Whether daemon diagnostics are visible */
const decisionStatus = async (ctx, projectIds, admin) => {
  const { services, paths } = ctx;
  const staleDecisions = await services.approvals.staleDecisions({
    projectIds,
  });
  const unfiledDecisions = [];
  if (admin) {
    const pending = await services.approvals.pending();
    const settings = await services.settings.get('orchestrator');
    for (const spec of orchestratorSpecs(settings).filter(o => o.enabled)) {
      const identity = identityOf(spec.id, paths);
      const unfiled = await services.kv.get(identity.kv, 'unfiledDecision');
      if (
        unfiled &&
        !pending.some(
          approval =>
            isDecision(approval) &&
            !isChecksProposal(approval) &&
            approval.requestedBy === identity.actor
        )
      ) {
        unfiledDecisions.push(spec.id);
      }
    }
  }
  return { staleDecisions, unfiledDecisions };
};

/**
 * The instance at a glance: this node, the orchestrator, jobs, requests,
 * follow-ups, approvals, today's usage, the cluster and the hold on the store's files.
 * A caller limited to some projects counts the jobs, approvals and usage of
 * those, and its own requests, and is not told why an orchestrator failed.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<Record<string, unknown>>} The status
 */
const getStatus = async (ctx, request) => {
  const { services, clock, nodeId } = ctx;
  const now = clock.now();
  const auth = authOf(request);
  const projectIds = await readScope(services, auth);
  const counts = await services.jobs.counts({ projectIds });
  const personId = requestPosterOf(auth);
  const requests = await requestStatus(
    services,
    personId,
    auth.role === 'admin',
    auth.personId ?? undefined
  );
  const pendingApprovals = await services.approvals.countPending({
    projectIds,
  });
  const pendingMemories = await services.memories.awaitingReview({
    projects: projectIds,
    admin: auth.role === 'admin',
    person: auth.via === 'web' ? auth.personId : null,
  });
  const decisions = await decisionStatus(
    ctx,
    projectIds,
    auth.role === 'admin'
  );
  const usageToday = await services.usage.totals({
    since: startOfUtcDay(now),
    projectIds,
  });
  const orchestrator = await orchestratorSummary(services, projectIds !== null);
  const orchestrators = await fleetSummary(services, projectIds !== null);
  const nodes = await services.nodes.list();
  const held = await services.queue.holds(nodes, { projectIds });
  const extras = await storeAndChat(ctx, auth, projectIds);
  const followups = await services.followups.counts(
    followupScope(auth, projectIds)
  );

  return {
    now,
    node: nodeSummary(
      ctx,
      nodes.find(node => node.id === nodeId)
    ),
    orchestrator,
    orchestrators,
    jobs: counts,
    held,
    requests,
    followups,
    approvals: { pending: pendingApprovals, ...decisions },
    memories: { pending: pendingMemories },
    usage: { today: usageToday },
    nodes: nodesSummary(nodes),
    ...extras,
  };
};

/** @param {FastifyRequest} request - Caller and notification change */
function inboxAction(request) {
  const change =
    request.method === 'POST'
      ? validate(notificationChange, request.body, 'body')
      : undefined;
  if (change && isPersonToken(authOf(request))) {
    throw forbidden(
      'a token may not change what its person is told: do it on the dashboard'
    );
  }
  if (change?.action === 'test' && !authOf(request).personId) {
    throw forbidden('Sign in with a linked profile to test delivery.');
  }
  return change;
}

/**
 * Resolve visibility before reading personal state.
 * @param {RouteContext} ctx - Daemon
 * @param {FastifyRequest} request - Caller
 * @returns The scoped page
 */
const inbox = async (ctx, request) => {
  const auth = authOf(request);
  const personId = auth.personId;
  const person = await (personId
    ? ctx.services.people.get(personId, { idOnly: true })
    : Promise.resolve(undefined));
  const projectIds = await readScope(ctx.services, auth);
  const change = inboxAction(request);
  const page = await notifications(
    ctx.services,
    {
      person,
      projectIds,
      recipientId: auth.personId ?? undefined,
      personId: requestPosterOf(auth),
      owner: inboxOwner(auth),
      admin: auth.role === 'admin',
      mayReview:
        auth.via === 'socket' ||
        (auth.via === 'web' && Boolean(auth.personId && auth.sessionHash)),
    },
    ctx.clock.now(),
    {
      ...validate(notificationQuery, request.query, 'query'),
      change: change?.action === 'test' ? undefined : change,
    }
  );
  if (change?.action === 'readSelected') {
    const ids = [...new Set(change.keys)];
    await audit(ctx.services, request, {
      action: change.read ? 'notifications.read' : 'notifications.unread',
      data: { scope: 'selected', ids, count: ids.length },
    });
  }
  if (!auth.personId) {
    return page;
  }
  const status = await deliveryStatus(
    ctx.services,
    auth.personId,
    change?.action === 'test'
      ? { channel: change.channel, now: ctx.clock.now() }
      : undefined
  );
  return { ...page, ...status };
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/notifications',
    config: { etag: true },
    preHandler: requireRead(),
    handler: inbox,
  },
  {
    method: 'POST',
    url: '/notifications',
    preHandler: requireRead(),
    handler: inbox,
  },
  {
    method: 'GET',
    url: '/status',
    preHandler: requireRead(),
    handler: getStatus,
  },
];

/**
 * The status overview.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerStatusRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
