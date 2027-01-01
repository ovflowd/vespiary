import { reads } from '#access/feeds.mjs';
import { MAIN_ORCHESTRATOR } from '#config/sections/agents.mjs';
import { startOfUtcDay } from '#core/clock.mjs';
import { VERSION } from '#core/version.mjs';
import { isTrusted } from '#messaging/model.mjs';
import { webChatOn } from '#messaging/web-chat.mjs';
import { loopDelays } from '#metrics/event-loop.mjs';
import { identityOf, orchestratorSpecs } from '#orchestrator/instances.mjs';
import { USAGE_LIMITED_KV } from '#services/constants.mjs';
import { isDecision, isChecksProposal } from '#services/decision-input.mjs';

import { authOf } from '../auth/caller.mjs';
import { requireRead } from '../auth/guard.mjs';
import { principalOf } from '../auth/rights.mjs';
import {
  dmKnownBy,
  dmReaderOf,
  readScope,
  requestPosterOf,
} from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { followupScope } from './followups.mjs';
import { inbox } from './notifications.mjs';
import { pushRoutes } from './push.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { UsageLimited } from '#orchestrator/types.d.ts' */
/** @import { ObservedWindow } from '#providers/types.d.ts' */

/**
 * @typedef {Record<string, unknown> & {
 * at: number | null,
 * nodeId: string | null,
 * usageLimited: UsageLimited | null,
 * usageWindows: ObservedWindow[]
 * }} OrchestratorSummary
 */

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */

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
 * @param {ReturnType<typeof orchestratorSpecs>} specs - The orchestrators
 * @param {Map<string, VespiaryEvent>} states - Their newest state events
 * @param {boolean} limited - Whether the caller is limited to some projects
 * @returns {Record<string, unknown>[]} One entry per orchestrator, `main` first
 */
const fleetSummary = (specs, states, limited) =>
  specs.map(({ id, enabled }) => {
    const event = states.get(id);

    return {
      id,
      enabled,
      state: event ? String(event.data.state ?? 'unknown') : 'unknown',
      at: event?.at ?? null,
      error: limited ? null : (event?.data.error ?? null),
      reason: limited ? null : (event?.data.reason ?? null),
    };
  });

/**
 * The store's driver, version, last backup and files, the daemon's event loop
 * delay,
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
  const searchIndex = await ctx.services.health.searchIndex();
  const version = await ctx.services.health.version();
  const backupAt = await ctx.services.backup.lastAt();
  const messaging = await ctx.services.settings.get('messaging');

  return {
    redMain,
    store: {
      driver: ctx.config.store.driver,
      version,
      backupAt,
      files,
      searchIndex,
    },
    eventLoop: loopDelays.get(ctx.services) ?? null,
    chat: {
      enabled: webChatOn(messaging),
      files: isTrusted(principalOf(auth)),
    },
  };
};

/**
 * @param {RouteContext['services']} services - Core services
 * @param {Auth} auth - The caller, who owes no reply to themselves
 * @returns {Promise<{ open: number, waiting: number, waitingForHuman: number, stale: number, behind: number }>}
 * Request counts scoped to what the caller reads, with human actions counted
 * for admins.
 */
const requestStatus = async (services, auth) => {
  const personId = requestPosterOf(auth);
  const dmReader = dmKnownBy(auth);
  const stale = await services.requests.countStale(personId, dmReader);
  const openRequests = await services.requests.countOpen({
    personId,
    dmReader,
  });
  const human = await services.requests.count({
    group: 'human',
    personId,
    exceptPersonId: auth.personId ?? undefined,
    // What a person is asked to answer is only what they can open.
    dmReader: dmReaderOf(auth),
  });
  const waitingForHuman = auth.role === 'admin' ? human : 0;
  const behind = await services.requests.countBehind(personId, dmReader);
  const waiting = await services.requests.count({
    group: 'waiting',
    personId,
    dmReader,
  });
  return { open: openRequests, waiting, waitingForHuman, stale, behind };
};

/**
 * @param {RouteContext['services']} services - Core services
 * @param {VespiaryEvent | undefined} orchestrator - Its newest state event
 * @param {boolean} limited - Caller has project-limited visibility
 * @returns {Promise<OrchestratorSummary>}
 * An unknown state before the first report, with usage data when available.
 */
const orchestratorSummary = async (services, orchestrator, limited) => {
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

/**
 * @param {RouteContext} ctx - Daemon
 * @param {string[] | null} projectIds - Visible projects
 * @param {boolean} admin - Whether daemon diagnostics are visible
 * @returns {Promise<{ staleDecisions: number, unfiledDecisions: string[] }>}
 * Unfiled decisions are listed by orchestrator id for admins.
 */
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

/** The reads each part of the status takes of a narrowed token. */
const PART_READS = Object.freeze({
  orchestrator: ['machines:read'],
  orchestrators: ['machines:read'],
  nodes: ['machines:read'],
  store: ['machines:read'],
  eventLoop: ['machines:read'],
  jobs: ['jobs:read'],
  followups: ['jobs:read'],
  held: ['jobs:read', 'queue:read'],
  requests: ['requests:read'],
  approvals: ['approvals:read'],
  memories: ['memory:read'],
  redMain: ['projects:read'],
});

/**
 * @param {Auth} auth - The caller
 * @param {Record<string, unknown>} status - All of it
 * @returns {Record<string, unknown>} It without the parts their switches do
 * not read, named in `hidden`
 */
const shownStatus = (auth, status) => {
  const hidden = Object.entries(PART_READS)
    .filter(([, needed]) => !reads(auth, ...needed))
    .map(([part]) => part);

  return hidden.length === 0
    ? status
    : {
        ...Object.fromEntries(
          Object.entries(status).filter(([part]) => !hidden.includes(part))
        ),
        hidden,
      };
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
  const requests = await requestStatus(services, auth);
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
  const limited = projectIds !== null;
  const section = await services.settings.get('orchestrator');
  const specs = orchestratorSpecs(section);
  const states = await services.eventsLog.orchestratorStates(
    specs.map(({ id }) => id)
  );
  const orchestrator = await orchestratorSummary(
    services,
    states.get(MAIN_ORCHESTRATOR),
    limited
  );
  const nodes = await services.nodes.list();
  const held = await services.queue.holds(nodes, { projectIds });
  const extras = await storeAndChat(ctx, auth, projectIds);
  const followups = await services.followups.counts(
    followupScope(auth, projectIds)
  );

  return shownStatus(auth, {
    now,
    node: nodeSummary(
      ctx,
      nodes.find(node => node.id === nodeId)
    ),
    orchestrator,
    orchestrators: fleetSummary(specs, states, limited),
    jobs: counts,
    held,
    requests,
    followups,
    approvals: { pending: pendingApprovals, ...decisions },
    memories: { pending: pendingMemories },
    usage: { today: usageToday },
    nodes: nodesSummary(nodes),
    ...extras,
  });
};

/** @type {RouteSpec[]} */
const ROUTES = [
  ...pushRoutes,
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
