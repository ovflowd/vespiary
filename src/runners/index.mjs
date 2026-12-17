import { SECOND_MS } from '#core/constants.mjs';
import { every } from '#core/schedule.mjs';

import { readCodexManifest } from './codex/manifest.mjs';
import { MESSAGE_RETENTION_MS } from './constants.mjs';
import { createSystemdDriver, probeHealth } from './driver.mjs';
import { createRunnerFiles } from './files.mjs';
import { GITHUB_API } from './github/constants.mjs';
import { createGithubHost } from './github/host.mjs';
import { readManifest } from './manifest.mjs';
import { createReconciler } from './reconciler.mjs';
import { registerRunnerRoutes } from './routes.mjs';
import { watchRunners } from './watch.mjs';

/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { ReconcilerDeps } from './types.d.ts' */

/**
 * The reconciler's collaborators: the real ones, or the test doubles given.
 *
 * @param {Partial<ReconcilerDeps>} options - Test doubles
 * @returns {ReconcilerDeps} The collaborators
 */
const reconcilerDeps = options => ({
  driver: options.driver ?? createSystemdDriver(),
  probe: options.probe ?? probeHealth,
  files: options.files ?? createRunnerFiles(),
  readManifest: options.readManifest ?? readManifest,
  readCodexManifest: options.readCodexManifest ?? readCodexManifest,
  github: options.github ?? {
    fetch: globalThis.fetch,
    apiUrl: GITHUB_API,
    now: Date.now,
  },
  host: options.host ?? createGithubHost(),
});

/**
 * Remote runners, on every node: the reconciler drives this node's pools,
 * and the leader raises alerts, prunes runner messages and releases or
 * cancels jobs held for a runner approval.
 *
 * @param {Partial<ReconcilerDeps> & { intervalMs?: number }} [options] - Test
 * doubles for systemd, probes, files and the manifest, and the tick
 * @returns {Module} The module
 */
export const createRunnersModule = (options = {}) => {
  const deps = reconcilerDeps(options);
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {(() => void) | undefined} */
  let unsubscribe;

  return {
    name: 'runners',

    /**
     * Starts the periodic reconcile and, on approval decisions, settles held
     * jobs at once.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      const log = ctx.log.child({ component: 'runners' });
      const reconciler = createReconciler(ctx, deps);
      const settings = await ctx.services.settings.get('runners');

      /**
       * Releases or cancels jobs whose runner approval was decided.
       *
       * @returns {Promise<void>}
       */
      const settle = async () => {
        if (ctx.isLeader()) {
          await ctx.services.runners.settleHeldJobs();
        }
      };

      /**
       * One tick; `every` skips it while the last one still runs.
       *
       * @returns {Promise<void>}
       */
      const tick = async () => {
        await reconciler.tick();
        await watchRunners(ctx);
        await settle();

        if (ctx.isLeader()) {
          await ctx.services.runners.pruneMessages(
            ctx.clock.now() - MESSAGE_RETENTION_MS
          );
        }
      };

      timer = every(
        options.intervalMs ?? settings.pollSec * SECOND_MS,
        tick,
        error => log.warn({ err: error }, 'runner tick failed')
      );
      /**
       * Settles at once when an approval is decided, logging a failure.
       *
       * @returns {Promise<void>}
       */
      const settleNow = async () => {
        try {
          await settle();
        } catch (error) {
          log.warn({ err: error }, 'settling held jobs failed');
        }
      };

      unsubscribe = ctx.events.on('approval.*', () => {
        void settleNow();
      });
    },

    /**
     * Stops the tick and the approval listener. Runner units keep running.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      clearInterval(timer);
      timer = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
    },

    /**
     * Mounts the admin API.
     *
     * @param {import('fastify').FastifyInstance} app - The /api/v1 scope
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async routes(app, ctx) {
      await registerRunnerRoutes(app, {
        ...ctx,
        probe: deps.probe,
        deps,
        github: deps.github,
        host: deps.host,
      });
    },
  };
};
