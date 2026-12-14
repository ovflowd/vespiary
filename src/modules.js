import { createModule as createAuthModule } from "./api/auth/index.js";
import { createModule as createClusterModule } from "./cluster/index.js";
import { createKeyedLocks } from "./core/schedule.js";
import { createModule as createExecutorModule } from "./executor/index.js";
import { createModule as createJanitorModule } from "./janitor/index.js";
import { createModule as createMcpModule } from "./mcp/index.js";
import { createModule as createMessagingModule } from "./messaging/index.js";
import { createModule as createMetricsModule } from "./metrics/index.js";
import { createModule as createOrchestratorModule } from "./orchestrator/index.js";
import { createModule as createProvidersModule } from "./providers/index.js";
import { createModule as createSecurityModule } from "./security/index.js";

/** @import { FastifyInstance } from 'fastify' */

/**
 * @typedef {object} ModuleContext
 * @property {import('./config/bootstrap.js').BootstrapConfig} config
 * @property {import('./services/index.js').Services} services
 * @property {import('./core/events.js').EventBus} events
 * @property {import('pino').Logger} log
 * @property {import('./core/paths.js').Paths} paths
 * @property {string} nodeId
 * @property {() => boolean} isLeader
 * @property {() => number} leaderEpoch            fencing epoch of this node's leadership, 0 when not leader
 * @property {() => Promise<boolean>} verifyLeader
 *   re-reads the lease row; false (and a step-down that stops leader-only modules) when this node no longer leads
 * @property {() => string | null} url             the API's TCP URL as local processes reach it (wildcard binds
 *   become loopback), null until the server listens
 * @property {import('./core/secrets.js').Secrets} secrets
 * @property {import('./core/clock.js').Clock} clock
 */

/**
 * @typedef {object} Module
 * @property {string} name
 * @property {boolean} [leaderOnly]   started only while this node is the cluster leader; stopped on loss
 * @property {(ctx: ModuleContext) => Promise<void>} [start]
 * @property {() => Promise<void>} [stop]   must be idempotent and finish within 10 s (8 s for leader-only modules,
 *   whose stop must end before a peer may take the leader lease over)
 * @property {(app: FastifyInstance, ctx: ModuleContext) => Promise<void>} [routes]       mounted under /api/v1
 * @property {(app: FastifyInstance, ctx: ModuleContext) => Promise<void>} [rootRoutes]   mounted at / (dashboard,
 *   /mcp, /metrics)
 */

const STOP_TIMEOUT_MS = 10_000;
/** A leader steps down TTL/2 (10 s) after its last renewal; its modules must stop inside the other half. */
const LEADER_STOP_TIMEOUT_MS = 8_000;

/**
 * Every module in start order. Routes of all of them are mounted at boot, whatever their leader state.
 * @returns {Module[]}
 */
export function createDefaultModules() {
  return [
    createProvidersModule(),
    createSecurityModule(),
    createAuthModule(),
    createMcpModule(),
    createClusterModule(),
    createMetricsModule(),
    createExecutorModule(),
    createJanitorModule(),
    createMessagingModule(),
    createOrchestratorModule(),
  ];
}

/**
 * Starts node-wide modules once, and leader-only modules whenever this node holds leadership. Transitions are
 * serialized, so a flapping leader signal never runs start and stop of one module concurrently.
 * @param {{ modules: Module[], ctx: ModuleContext, stopTimeoutMs?: number, leaderStopTimeoutMs?: number }} options
 */
export function createModuleRegistry({
  modules,
  ctx,
  stopTimeoutMs = STOP_TIMEOUT_MS,
  leaderStopTimeoutMs = LEADER_STOP_TIMEOUT_MS,
}) {
  const log = ctx.log.child({ component: "modules" });
  /** @type {Set<string>} */
  const running = new Set();
  /** Stops that timed out and are still running: such a module is not started again until its stop settles. */
  /** @type {Set<string>} */
  const stopping = new Set();
  const locks = createKeyedLocks();
  let closed = false;

  /**
   * @param {() => Promise<void>} fn
   * @returns {Promise<void>}
   */
  const serialize = (fn) => locks.run("modules", fn);

  /** @param {Module} module */
  const startOne = async (module) => {
    if (running.has(module.name)) return;
    if (stopping.has(module.name)) {
      log.warn({ module: module.name }, "module is still stopping; it starts once its stop finishes");
      return;
    }
    try {
      await module.start?.(ctx);
      running.add(module.name);
      log.info({ module: module.name }, "module started");
    } catch (error) {
      log.error({ err: error, module: module.name }, "module failed to start");
    }
  };

  /**
   * A stop that outlives its timeout keeps the module marked as stopping; once it settles, the module starts again if
   * this node should run it by then.
   * @param {Module} module
   */
  const lateStop = (module) => {
    stopping.add(module.name);
    return () => {
      stopping.delete(module.name);
      log.info({ module: module.name }, "module finished stopping late");
      if (!closed && module.leaderOnly && ctx.isLeader()) void serialize(() => startOne(module));
    };
  };

  /**
   * @param {Module} module
   * @param {number} timeoutMs
   */
  const stopOne = async (module, timeoutMs) => {
    if (!running.has(module.name)) return;
    running.delete(module.name);
    const stopped = Promise.resolve(module.stop?.());
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(() => resolve(true), timeoutMs);
      timer.unref();
    });
    try {
      const late = await Promise.race([stopped.then(() => false), timedOut]);
      if (late) {
        log.error({ module: module.name }, `module did not stop within ${timeoutMs} ms`);
        const settled = lateStop(module);
        stopped.then(settled, (error) => {
          log.error({ err: error, module: module.name }, "module failed to stop cleanly");
          settled();
        });
      } else {
        log.info({ module: module.name }, "module stopped");
      }
    } catch (error) {
      log.error({ err: error, module: module.name }, "module failed to stop cleanly");
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    modules,

    /** Starts node-wide modules, then leader-only ones if `ctx.isLeader()`. */
    start() {
      return serialize(async () => {
        for (const module of modules) {
          if (closed) return;
          if (!module.leaderOnly || ctx.isLeader()) await startOne(module);
        }
      });
    },

    /** @param {boolean} leader */
    setLeader(leader) {
      return serialize(async () => {
        if (closed) return;
        const leaderModules = modules.filter((module) => module.leaderOnly);
        if (leader) {
          for (const module of leaderModules) await startOne(module);
        } else {
          for (const module of leaderModules.toReversed()) await stopOne(module, leaderStopTimeoutMs);
        }
      });
    },

    /** Stops everything in reverse start order. */
    stop() {
      return serialize(async () => {
        closed = true;
        for (const module of modules.toReversed()) await stopOne(module, stopTimeoutMs);
      });
    },

    /** @param {string} name */
    isRunning(name) {
      return running.has(name);
    },

    /** @param {string} name */
    isStopping(name) {
      return stopping.has(name);
    },
  };
}
