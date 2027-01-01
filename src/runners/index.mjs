import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { SECOND_MS } from '#core/constants.mjs';
import { every, stopTimers } from '#core/schedule.mjs';

import { readCodexManifest } from './codex/manifest.mjs';
import { MESSAGE_RETENTION_MS } from './constants.mjs';
import { createSystemdDriver, probeHealth } from './driver.mjs';
import { createRunnerFiles } from './files.mjs';
import { GITHUB_API } from './github/constants.mjs';
import { createGithubHost } from './github/host.mjs';
import { readManifest } from './manifest.mjs';
import { setNodeRunnerDeps } from './node-deps.mjs';
import { createReconciler } from './reconciler.mjs';
import { registerRunnerRoutes } from './routes.mjs';
import { watchRunners } from './watch.mjs';

/** @import {FastifyInstance} from 'fastify' */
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
  tunnel: options.tunnel ?? getTunnelHub,
});

/**
 * Releases or cancels jobs whose runner approval was decided, on the leader.
 * The others only repair waits, in case the leader is older and keeps none.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
const settleHeld = async ctx => {
  if (!ctx.isLeader()) {
    await ctx.services.runners.repairHeldJobs();

    return;
  }

  await ctx.services.runners.settleHeldJobs();
};

/**
 * One tick: this node's pools, then, on the leader, alerts, held jobs and
 * old runner messages.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ tick: () => Promise<void> }} reconciler - This node's reconciler
 * @returns {Promise<void>}
 */
const runTick = async (ctx, reconciler) => {
  await reconciler.tick();
  await watchRunners(ctx);
  await settleHeld(ctx);

  if (ctx.isLeader()) {
    await ctx.services.runners.pruneMessages(
      ctx.clock.now() - MESSAGE_RETENTION_MS
    );
  }
};

/**
 * Keep the periodic reconciliation loop running after a failed tick.
 *
 * @param {{ warn: (data: object, message: string) => void }} log - The log
 * @param {string} message - What failed
 * @returns {(error: unknown) => void} The handler
 */
const warn = (log, message) => error => log.warn({ err: error }, message);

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
  /** @type {NodeJS.Timeout[]} */
  let timers = [];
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

      setNodeRunnerDeps(ctx, deps);
      const settings = await ctx.services.settings.get('runners');

      /**
       * One tick; `every` skips it while the last one still runs.
       *
       * @returns {Promise<void>}
       */
      const tick = () => runTick(ctx, reconciler);

      const intervalMs = options.intervalMs ?? settings.pollSec * SECOND_MS;

      timers = [
        every(intervalMs, tick, warn(log, 'runner tick failed')),
        // Apart from the tick: a satellite that answers slowly delays only
        // its own pools.
        every(
          intervalMs,
          reconciler.satellites,
          warn(log, 'satellite runner tick failed')
        ),
      ];
      /**
       * Settles at once when an approval is decided, logging a failure.
       *
       * @returns {Promise<void>}
       */
      const settleNow = async () => {
        try {
          await settleHeld(ctx);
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
      unsubscribe?.();
      unsubscribe = undefined;
      await stopTimers(timers);
      timers = [];
    },

    /**
     * Mounts the admin API.
     *
     * @param {FastifyInstance} app - The /api/v1 scope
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
