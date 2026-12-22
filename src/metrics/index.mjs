import { every } from '#core/schedule.mjs';

import { SAMPLE_MS } from './constants.mjs';
import { registerOverviewRoute, registerPrometheusRoute } from './routes.mjs';
import { createMetricsSampler } from './sampling.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { MetricsOptions } from './types.d.ts' */

/**
 * The metrics module: host stats and event loop delay every 10 s into `nodes.stats` and `samples`,
 * per-job and orchestrator CPU/RSS, `GET /metrics` in the Prometheus text
 * format, and `GET /api/v1/metrics/overview` for the dashboard and `vespiary
 * metrics`.
 *
 * @param {MetricsOptions} [options] - Sampling intervals and injected
 * collectors
 * @returns {Module} The module
 */
export const createMetricsModule = (options = {}) => {
  const sampleMs = options.sampleMs ?? SAMPLE_MS;
  const sampler = createMetricsSampler(options);
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {Promise<void> | null} */
  let running = null;

  /**
   * Runs one sampling tick, remembered so `stop` can wait for it.
   *
   * @param {ModuleContext} ctx - The module context
   * @returns {Promise<void>}
   */
  const runTick = async ctx => {
    running = sampler.tick(ctx);

    try {
      await running;
    } finally {
      running = null;
    }
  };

  return {
    name: 'metrics',

    /**
     * Takes a first sample, then one every `sampleMs`.
     *
     * @param {ModuleContext} ctx - The module context
     */
    async start(ctx) {
      if (timer) {
        return;
      }

      sampler.eventLoop.start();
      await runTick(ctx);
      timer = every(
        sampleMs,
        () => runTick(ctx),
        error =>
          ctx.log.warn(
            { err: error, component: 'metrics' },
            'metrics tick failed'
          )
      );
    },

    /** Stops sampling and waits for a tick in progress. */
    async stop() {
      if (timer) {
        clearInterval(timer);
      }

      timer = null;
      sampler.eventLoop.stop();
      await running;
    },

    /**
     * Mounts the overview route.
     *
     * @param {FastifyInstance} app - The API's Fastify instance
     * @param {ModuleContext} ctx - The module context
     */
    async routes(app, ctx) {
      registerOverviewRoute(app, ctx, sampler.live);
    },

    /**
     * Mounts the Prometheus route.
     *
     * @param {FastifyInstance} app - The root Fastify instance
     * @param {ModuleContext} ctx - The module context
     */
    async rootRoutes(app, ctx) {
      registerPrometheusRoute(app, ctx, sampler.live);
    },
  };
};
