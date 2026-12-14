import { requireRead } from '#api/auth/guard.mjs';
import { READ_ROLES } from '#api/constants.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { unauthenticated } from '#core/errors.mjs';

import { anonymousMetricsAllowed } from './access.mjs';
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
 * @returns {Promise<Record<keyof typeof OVERVIEW_WINDOWS, unknown>>} One
 * summary per window
 */
const usageWindows = async (ctx, now) => {
  /**
   * Usage per provider since some days ago.
   *
   * @param {number} days - How far back the window reaches
   * @returns {ReturnType<ModuleContext['services']['usage']['summary']>} The
   * summary
   */
  const summary = days =>
    ctx.services.usage.summary({ by: 'provider', since: now - days * DAY_MS });
  const day = await summary(OVERVIEW_WINDOWS.day);
  const week = await summary(OVERVIEW_WINDOWS.week);
  const month = await summary(OVERVIEW_WINDOWS.month);

  return { day, week, month };
};

/**
 * Mounts `GET /api/v1/metrics/overview` for the dashboard and `vespiary
 * metrics`.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @param {LiveMetrics} live - The latest host and process readings
 */
export const registerOverviewRoute = (app, ctx, live) => {
  app.get('/metrics/overview', { preHandler: requireRead() }, async () => {
    const counts = await ctx.services.jobs.counts();
    const usage = await usageWindows(ctx, ctx.clock.now());
    const approvalsPending = await ctx.services.approvals.countPending();
    const requestsOpen = await ctx.services.requests.countOpen();

    return {
      nodeId: ctx.nodeId,
      host: live.host,
      processes: live.processes,
      jobs: counts,
      usage,
      approvalsPending,
      requestsOpen,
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
    const allowed =
      readable ||
      anonymousMetricsAllowed(request, ctx.config.listen.trustProxy);
    if (!allowed) {
      throw unauthenticated(
        'a read token is needed for /metrics, except directly from this host'
      );
    }

    const text = await renderMetrics(ctx, live);
    reply.type(PROMETHEUS_CONTENT_TYPE);

    return text;
  });
};
