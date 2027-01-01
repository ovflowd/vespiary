import { createAuthModule } from '#api/auth/index.mjs';
import { createForwardsModule } from '#cluster/forwards.mjs';
import { createClusterModule } from '#cluster/index.mjs';
import { createKeyedLocks, withTimeout } from '#core/schedule.mjs';
import { createExecutorModule } from '#executor/index.mjs';
import { createGitModule } from '#git/index.mjs';
import { createIntegrationsModule } from '#integrations/index.mjs';
import { createJanitorModule } from '#janitor/schedule.mjs';
import { createMcpModule } from '#mcp/index.mjs';
import { createMessagingModule } from '#messaging/index.mjs';
import { createMetricsModule } from '#metrics/index.mjs';
import { createOrchestratorModule } from '#orchestrator/index.mjs';
import { createProvidersModule } from '#providers/index.mjs';
import { createRunnersModule } from '#runners/index.mjs';
import { createSecurityModule } from '#security/index.mjs';
import { createAlertsModule } from '#services/alert-watch.mjs';
import { createSourcesModule } from '#sources/index.mjs';
import { isStoreAway } from '#store/errors.mjs';
import { untilStoreAnswers } from '#store/until-answers.mjs';
import { createUpdatesModule } from '#updates/index.mjs';

import { LEADER_STOP_TIMEOUT_MS, STOP_TIMEOUT_MS } from './constants.mjs';

/** @import { Module, ModuleContext, RegistryOptions } from '#src/types.d.ts' */

/** The lock every transition takes, so they run one at a time. */
const TRANSITIONS = 'modules';

/**
 * Every module in start order. Routes of all of them are mounted at boot,
 * whatever their leader state.
 *
 * @returns {Module[]} The modules
 */
export const createDefaultModules = () => {
  const messaging = createMessagingModule();

  return [
    createProvidersModule(),
    createSecurityModule(),
    createAuthModule(),
    createMcpModule(),
    createClusterModule(),
    createForwardsModule(),
    createGitModule(),
    createMetricsModule(),
    createAlertsModule(),
    createExecutorModule(),
    createJanitorModule(),
    createRunnersModule(),
    createUpdatesModule(),
    createSourcesModule(),
    // Chat channels are tested through the hub, which only the leader runs.
    createIntegrationsModule({ hub: messaging.hub }),
    messaging,
    createOrchestratorModule(),
  ];
};

/**
 * Runs a module's stop.
 *
 * @param {Module} module - The module
 * @returns {Promise<void>}
 */
const runStop = async module => {
  await module.stop?.();
};

/**
 * Whether a stop finished within a timeout.
 *
 * @param {Promise<void>} stopped - The stop
 * @param {number} timeoutMs - How long to wait
 * @returns {Promise<boolean>} True when it finished in time; rejects when it
 * failed in time
 */
const settlesWithin = async (stopped, timeoutMs) => {
  /**
   * The stop, marked as on time.
   *
   * @returns {Promise<true>} True once stopped
   */
  const onTime = async () => {
    await stopped;

    return true;
  };

  const result = await withTimeout(onTime(), timeoutMs);

  return result === true;
};

/**
 * Starts node-wide modules once, and leader-only modules whenever this node
 * holds leadership. Transitions are serialized, so a flapping leader signal
 * never runs start and stop of one module concurrently.
 */
class ModuleRegistry {
  #ctx;
  #log;
  #stopTimeoutMs;
  #leaderStopTimeoutMs;
  #locks = createKeyedLocks();
  #closed = false;

  /** @type {Set<string>} */
  #running = new Set();

  /**
   * Stops that timed out and are still running: such a module is not started
   * again until its stop settles.
   *
   * @type {Set<string>}
   */
  #stopping = new Set();

  /**
   * Wires the modules to the shared context; nothing starts until `start`.
   *
   * @param {RegistryOptions} options - The modules, their context and the stop
   * timeouts
   */
  constructor({ modules, ctx, stopTimeoutMs, leaderStopTimeoutMs }) {
    this.modules = modules;
    this.#ctx = ctx;
    this.#log = ctx.log.child({ component: 'modules' });
    this.#stopTimeoutMs = stopTimeoutMs ?? STOP_TIMEOUT_MS;
    this.#leaderStopTimeoutMs = leaderStopTimeoutMs ?? LEADER_STOP_TIMEOUT_MS;
  }

  /**
   * Starts node-wide modules, then leader-only ones if `ctx.isLeader()`.
   *
   * @returns {Promise<void>}
   */
  start() {
    return this.#serialize(async () => {
      for (const module of this.modules) {
        if (this.#closed) {
          return;
        }

        if (!module.leaderOnly || this.#ctx.isLeader()) {
          await this.#startOne(module);
        }
      }
    });
  }

  /**
   * Starts or stops the leader-only modules.
   *
   * @param {boolean} leader - Whether this node now leads
   * @returns {Promise<void>}
   */
  setLeader(leader) {
    return this.#serialize(async () => {
      if (this.#closed) {
        return;
      }

      const leaderModules = this.modules.filter(module => module.leaderOnly);

      if (leader) {
        for (const module of leaderModules) {
          await this.#startOne(module);
        }

        return;
      }

      for (const module of leaderModules.toReversed()) {
        await this.#stopOne(module, this.#leaderStopTimeoutMs);
      }
    });
  }

  /**
   * Stops everything in reverse start order.
   *
   * @returns {Promise<void>}
   */
  stop() {
    // At once, for a start that waits for the database.
    this.#closed = true;

    return this.#serialize(async () => {
      for (const module of this.modules.toReversed()) {
        await this.#stopOne(module, this.#stopTimeoutMs);
      }
    });
  }

  /**
   * Whether a module is running.
   *
   * @param {string} name - The module name
   * @returns {boolean} True while started
   */
  isRunning(name) {
    return this.#running.has(name);
  }

  /**
   * Whether a module's stop timed out and is still running.
   *
   * @param {string} name - The module name
   * @returns {boolean} True until that stop settles
   */
  isStopping(name) {
    return this.#stopping.has(name);
  }

  /**
   * Runs a transition after the ones before it.
   *
   * @param {() => Promise<void>} transition - The transition
   * @returns {Promise<void>}
   */
  #serialize(transition) {
    return this.#locks.run(TRANSITIONS, transition);
  }

  /**
   * Whether this node should run a module now.
   *
   * @param {Module} module - The module
   * @returns {boolean} False for one of the leader elsewhere, and once closed
   */
  #shouldRun({ leaderOnly }) {
    return !this.#closed && (!leaderOnly || this.#ctx.isLeader());
  }

  /**
   * Starts a module once. When the database goes away under it, what it had
   * begun is taken back, for the next try.
   *
   * @param {Module} module - The module
   * @returns {Promise<void>}
   */
  async #tryStart(module) {
    try {
      await module.start?.(this.#ctx);
    } catch (error) {
      if (isStoreAway(error)) {
        await runStop(module).catch(() => {});
      }

      throw error;
    }
  }

  /**
   * Starts a module unless it runs or is still stopping; a failure is
   * logged. While the database is away it tries again, as long as this node
   * should run the module.
   *
   * @param {Module} module - The module
   * @returns {Promise<void>}
   */
  async #startOne(module) {
    const { name } = module;

    if (this.#running.has(name)) {
      return;
    }

    if (this.#stopping.has(name)) {
      this.#log.warn(
        { module: name },
        'module is still stopping; it starts once its stop finishes'
      );

      return;
    }

    try {
      await untilStoreAnswers(() => this.#tryStart(module), {
        log: this.#log,
        failure: `module ${name} failed to start`,
        /**
         * Asked between two tries.
         *
         * @returns {boolean} Whether to try again
         */
        wanted: () => this.#shouldRun(module),
      });
      this.#running.add(name);
      this.#log.info({ module: name }, 'module started');
    } catch (error) {
      this.#log.error({ err: error, module: name }, 'module failed to start');
    }
  }

  /**
   * Stops a running module, waiting at most `timeoutMs`.
   *
   * @param {Module} module - The module
   * @param {number} timeoutMs - How long its stop may take
   * @returns {Promise<void>}
   */
  async #stopOne(module, timeoutMs) {
    const { name } = module;

    if (!this.#running.has(name)) {
      return;
    }

    this.#running.delete(name);

    const stopped = runStop(module);

    try {
      const onTime = await settlesWithin(stopped, timeoutMs);

      if (onTime) {
        this.#log.info({ module: name }, 'module stopped');

        return;
      }

      this.#log.error(
        { module: name },
        `module did not stop within ${timeoutMs} ms`
      );
      void this.#awaitLateStop(module, stopped);
    } catch (error) {
      this.#log.error(
        { err: error, module: name },
        'module failed to stop cleanly'
      );
    }
  }

  /**
   * Keeps a module whose stop outlived its timeout marked as stopping; once
   * the stop settles, starts the module again if this node should run it by
   * then.
   *
   * @param {Module} module - The module
   * @param {Promise<void>} stopped - Its stop
   * @returns {Promise<void>}
   */
  async #awaitLateStop(module, stopped) {
    const { name } = module;

    this.#stopping.add(name);

    try {
      await stopped;
    } catch (error) {
      this.#log.error(
        { err: error, module: name },
        'module failed to stop cleanly'
      );
    }

    this.#stopping.delete(name);
    this.#log.info({ module: name }, 'module finished stopping late');

    if (!this.#closed && module.leaderOnly && this.#ctx.isLeader()) {
      void this.#serialize(() => this.#startOne(module));
    }
  }
}

/**
 * Creates the registry that starts node-wide modules once and leader-only
 * modules whenever this node leads.
 *
 * @param {RegistryOptions} options - The modules, their context and the stop
 * timeouts
 * @returns {ModuleRegistry} The registry
 */
export const createModuleRegistry = options => new ModuleRegistry(options);
