import { conflict } from '#core/errors.mjs';

import { FIRST_RUN_DELAY_MS, INTERVAL_MS } from './constants.mjs';
import { defaultJanitorDeps } from './janitor.mjs';
import { registerJanitor } from './registry.mjs';
import { runPass } from './report.mjs';
import { registerRoutes } from './routes.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { JanitorDeps, JanitorReport } from './types.d.ts' */

/**
 * @typedef {object} JanitorModuleOptions
 * @property {Partial<JanitorDeps>} [deps] - Stand-ins for the system, for tests
 * @property {number} [intervalMs] - 0 disables the schedule (tests drive `run`)
 * @property {number} [firstRunDelayMs] - How long after start the first
 * scheduled pass waits
 */

/**
 * The `janitor` module runs on every node (each node cleans its own worktrees,
 * job dirs and logs; only the leader prunes the shared event, sample and audit
 * tables). Scheduled passes apply; manual ones are dry runs unless asked.
 *
 * @param {JanitorModuleOptions} [options] - Test seams and the schedule
 * @returns {Module} The module
 */
export const createJanitorModule = (options = {}) => {
  const deps = { ...defaultJanitorDeps(), ...options.deps };
  const intervalMs = options.intervalMs ?? INTERVAL_MS;
  /** @type {NodeJS.Timeout[]} */
  let timers = [];
  /** @type {Promise<JanitorReport> | null} */
  let running = null;

  /**
   * Runs one pass unless one is already running.
   *
   * @param {ModuleContext} ctx - The module context
   * @param {{ apply: boolean, full: boolean, scheduled?: boolean }} request
   * - Apply or dry run, forced full or not, and whether nobody asked for it
   * @returns {Promise<JanitorReport>} The pass's report
   */
  const run = async (ctx, request) => {
    if (running) {
      throw conflict('a janitor pass is already running');
    }

    running = runPass(ctx, deps, request);

    try {
      return await running;
    } finally {
      running = null;
    }
  };

  /**
   * The scheduled pass: applies, and skips its turn while another pass runs.
   *
   * @param {ModuleContext} ctx - The module context
   * @returns {Promise<void>}
   */
  const scheduled = async ctx => {
    if (running) {
      return;
    }

    try {
      await run(ctx, { apply: true, full: false, scheduled: true });
    } catch (error) {
      ctx.log.error({ err: error }, 'janitor pass failed');
    }
  };

  return {
    name: 'janitor',

    /**
     * Schedules the janitor passes, the first one shortly after start.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      registerJanitor(ctx, request => run(ctx, request));

      if (intervalMs <= 0) {
        return;
      }

      timers = [
        setTimeout(
          () => void scheduled(ctx),
          options.firstRunDelayMs ?? FIRST_RUN_DELAY_MS
        ),
        setInterval(() => void scheduled(ctx), intervalMs),
      ];

      for (const timer of timers) {
        timer.unref();
      }
    },

    /**
     * Cancels the scheduled passes and waits for a running one.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      for (const timer of timers) {
        clearTimeout(timer);
      }

      timers = [];
      // Whoever started it hears how it ended.
      await running?.catch(() => {});
    },

    /**
     * The last report, and manual passes.
     *
     * @param {FastifyInstance} app - The API's Fastify instance
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    routes: async (app, ctx) => registerRoutes(app, { ctx, run }),
  };
};
