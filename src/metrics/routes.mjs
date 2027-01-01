import { authOf } from '#api/auth/caller.mjs';
import { requireRead } from '#api/auth/guard.mjs';
import {
  isProjectLimited,
  dmKnownBy,
  readScope,
  requestPosterOf,
  visibleJobItems,
} from '#api/auth/scope/visibility.mjs';
import { READ_ROLES } from '#api/constants.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { forbidden, unauthenticated } from '#core/errors.mjs';

import { anonymousMetricsAllowed, hasPublicAddress } from './access.mjs';
import { OVERVIEW_WINDOWS, PROMETHEUS_CONTENT_TYPE } from './constants.mjs';
import { renderMetrics } from './render.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { LiveMetrics } from './types.d.ts' */

/**
 * Usage per provider over the last day, week and month.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {number} now - The current time
 * @param {readonly string[] | null} projectIds - Only the usage of these
 * projects' jobs, or null for all
 * @returns {Promise<Record<keyof typeof OVERVIEW_WINDOWS, unknown>>} One
 * summary per window
 */
const usageWindows = async (ctx, now, projectIds) => {
  /**
   * Usage per provider since some days ago.
   *
   * @param {number} days - How far back the window reaches
   * @returns {ReturnType<ModuleContext['services']['usage']['summary']>} The
   * summary
   */
  const summary = days =>
    ctx.services.usage.summary({
      by: 'provider',
      since: now - days * DAY_MS,
      projectIds,
    });
  const day = await summary(OVERVIEW_WINDOWS.day);
  const week = await summary(OVERVIEW_WINDOWS.week);
  const month = await summary(OVERVIEW_WINDOWS.month);

  return { day, week, month };
};

/**
 * Mounts `GET /api/v1/metrics/overview` for the dashboard and `vespiary
 * metrics`; a caller limited to some projects counts those, and its own
 * requests.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @param {LiveMetrics} live - The latest host and process readings
 */
export const registerOverviewRoute = (app, ctx, live) => {
  app.get('/metrics/overview', { preHandler: requireRead() }, async request => {
    const auth = authOf(request);
    const projectIds = await readScope(ctx.services, auth);
    const counts = await ctx.services.jobs.counts({ projectIds });
    const usage = await usageWindows(ctx, ctx.clock.now(), projectIds);
    const approvalsPending = await ctx.services.approvals.countPending({
      projectIds,
    });
    const requestsOpen = await ctx.services.requests.countOpen({
      personId: requestPosterOf(auth),
      dmReader: dmKnownBy(auth),
    });
    const jobs = await visibleJobItems(ctx.services, auth, live.processes.jobs);

    /**
     * @param {string} box - A Read switch
     * @returns {boolean} Whether the caller counts what it covers
     */
    const reads = box => !auth.boxes || auth.boxes.includes(box);

    return {
      nodeId: ctx.nodeId,
      host: live.host,
      eventLoop: live.eventLoop,
      processes: {
        ...live.processes,
        jobs: reads('jobs:read') ? jobs : [],
      },
      ...(reads('jobs:read') && { jobs: counts }),
      usage,
      ...(reads('approvals:read') && { approvalsPending }),
      ...(reads('requests:read') && { requestsOpen }),
    };
  });
};

/**
 * Mounts `GET /metrics` in the Prometheus text format. Loopback is open to
 * every process on this host, the agents included (they leave out their
 * token): a token whose role cannot read gets what no token gets, not less.
 *
 * @param {FastifyInstance} app - The root Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @param {LiveMetrics} live - The latest host and process readings
 */
export const registerPrometheusRoute = (app, ctx, live) => {
  app.get('/metrics', async (request, reply) => {
    const role = request.auth?.role;
    const readable =
      role !== undefined &&
      /** @type {readonly string[]} */ (READ_ROLES).includes(role);
    const published = await hasPublicAddress(ctx.services);
    const anonymous = anonymousMetricsAllowed(
      request,
      published || ctx.config.listen.trustProxy
    );
    if (!readable && !anonymous) {
      throw unauthenticated(
        'a read token is needed for /metrics (vespiary tokens create --for <name> --allow none), except over the socket or, without a proxy or public address, directly from this host'
      );
    }

    // Its series name every job and count every project's; whoever may read
    // it with no token at all may still.
    if (isProjectLimited(request.auth) && !anonymous) {
      throw forbidden(
        'a person limited to some projects cannot read every job in /metrics'
      );
    }

    const text = await renderMetrics(ctx, live);
    reply.type(PROMETHEUS_CONTENT_TYPE);

    return text;
  });
};
