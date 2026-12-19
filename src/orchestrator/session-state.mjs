import { createKeyedLocks } from '#core/schedule.mjs';

import { initialGuardState, usageLimitedOf } from './guard.mjs';
import { settingsFor } from './instances.mjs';

/** @import { Logger } from 'pino' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Clock } from '#core/types.d.ts' */

/**
 * @import {
 *   ProviderAdapter,
 * } from '#providers/types.d.ts'
 */
/** @import { Services } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Coordinator } from './coordinator.mjs' */

/**
 * @import {
 *   DecidedApproval,
 *   GuardAction,
 *   CoordinatedMember,
 *   GuardState,
 *   MemberHealth,
 *   Observation,
 *   OrchestratorIdentity,
 *   OrchestratorState,
 *   Session,
 * } from './types.d.ts'
 */

const sessionLocks = createKeyedLocks();

/**
 * The state the controller and its tmux and headless drivers share, and the
 * small operations on it. One instance per controller; the drivers get it
 * explicitly.
 */
export class SessionState {
  /** @type {OrchestratorState} */
  state = 'stopped';

  /** @type {Session | null} */
  session = null;

  /** This node runs the controller: it is the leader and the module started. */
  active = false;

  manualStop = false;

  launches = 0;

  /** @type {string | null} */
  lastError = null;

  /** @type {Observation} */
  lastObservation = {
    busy: false,
    dialog: false,
    screen: null,
    idleMs: 0,
    pending: { requests: 0, jobs: 0, approvals: 0 },
  };

  /** @type {Map<string, DecidedApproval>} */
  decidedApprovals = new Map();

  /**
   * Creates the runtime of one controller.
   *
   * @param {object} deps - What the runtime works with
   * @param {ModuleContext} deps.ctx - The module context
   * @param {(id: string) => ProviderAdapter} deps.getProvider - Looks up a
   * provider adapter
   * @param {OrchestratorIdentity} deps.identity - Which orchestrator this is,
   * and where it keeps its state
   * @param {Coordinator} deps.coordinator - Shares work with the other
   * orchestrators
   */
  constructor({ ctx, getProvider, identity, coordinator }) {
    /** @type {ModuleContext} */
    this.ctx = ctx;
    this.identity = identity;
    /** The orchestrator's id. */
    this.id = identity.id;
    /** Its key-value namespace. */
    this.kv = identity.kv;
    /** Its working folder. */
    this.dir = identity.dir;
    this.coordinator = coordinator;
    /** @type {Services} */
    this.services = ctx.services;
    /** @type {string} */
    this.nodeId = ctx.nodeId;
    /** @type {Clock} */
    this.clock = ctx.clock;
    this.getProvider = getProvider;
    /** @type {Logger} */
    this.log = ctx.log.child({
      component: 'orchestrator',
      orchestrator: identity.id,
    });
    this.stateSince = ctx.clock.now();
    /** @type {GuardState} */
    this.guard = initialGuardState(ctx.clock.now());
  }

  /**
   * This orchestrator's settings: the shared section with its own provider,
   * model, account, mode and switch.
   *
   * @returns {Promise<Settings['orchestrator']>} The settings
   */
  async orchestratorSettings() {
    const section = await this.services.settings.get('orchestrator');

    return settingsFor(section, this.id);
  }

  /**
   * Keep the running target through turns and guard restarts.
   * @returns {Promise<Settings['orchestrator']>} Active settings
   */
  async activeSettings() {
    const settings = await this.orchestratorSettings();
    if (!this.session) {
      return settings;
    }
    const { provider, model, effort, mode } = this.session;
    return {
      ...settings,
      provider: /** @type {typeof settings.provider} */ (provider),
      account: settings.failoverAccounts?.includes(this.session.accountId ?? '')
        ? this.session.accountId
        : settings.account,
      model,
      effort,
      mode,
    };
  }

  /**
   * Reads a value of this orchestrator's key-value namespace.
   *
   * @param {string} key - The key
   * @returns {Promise<any>} The value, undefined when unset
   */
  kvGet(key) {
    return this.services.kv.get(this.kv, key);
  }

  /**
   * Writes a value of this orchestrator's key-value namespace.
   *
   * @param {string} key - The key
   * @param {unknown} value - The value
   * @returns {Promise<void>}
   */
  async kvSet(key, value) {
    await this.services.kv.set(this.kv, key, value);
  }

  /**
   * Deletes a value of this orchestrator's key-value namespace.
   *
   * @param {string} key - The key
   * @returns {Promise<void>}
   */
  async kvDelete(key) {
    await this.services.kv.delete(this.kv, key);
  }

  /**
   * This orchestrator as a member of the coordination.
   *
   * @returns {CoordinatedMember} Its id and health
   */
  member() {
    return { id: this.id, health: this.health.bind(this) };
  }

  /**
   * How this orchestrator looks to the router.
   *
   * @returns {Promise<MemberHealth>} Whether it can take work
   */
  async health() {
    const settings = await this.orchestratorSettings();
    const limited = usageLimitedOf(this.guard.usageLimit);
    const eligible = this.active && settings.enabled && !this.manualStop;

    return {
      eligible,
      healthy: eligible && !limited && this.state !== 'failed',
      limited,
    };
  }

  /**
   * Records whether a human stopped the orchestrator, so a daemon restart keeps
   * it stopped.
   *
   * @param {boolean} manualStop - Stopped by hand
   * @returns {Promise<void>}
   */
  async setManualStop(manualStop) {
    this.manualStop = manualStop;
    await this.kvSet('manualStop', manualStop);
  }

  /**
   * Restores the guard and the manual stop saved by the last run.
   *
   * @returns {Promise<void>}
   */
  async restore() {
    const saved = await this.kvGet('guard');
    if (saved) {
      this.guard = {
        ...initialGuardState(this.clock.now()),
        ...saved,
        nudgesInRow: saved.awaitingSince === undefined ? 0 : saved.nudgesInRow,
        signature: null,
        selfTyped: false,
        lastActivityAt: this.clock.now(),
      };
    }

    const stoppedFlag = await this.kvGet('manualStop');
    this.manualStop = Boolean(stoppedFlag);
  }

  /**
   * Runs session changes and tmux interactions one at a time, so a nudge never
   * interleaves with a restart.
   *
   * @template T
   * @param {() => Promise<T>} fn - The work
   * @returns {Promise<T>} Its result
   */
  serial(fn) {
    return sessionLocks.run(this.id, fn);
  }

  /**
   * Re-reads the leader lease before an action others can see (typing, starting
   * a session, running a turn), so a node that lost leadership and has not
   * stopped yet does nothing a new leader's orchestrator might also do.
   *
   * @param {string} action - What is about to happen, for the log
   * @returns {Promise<boolean>} True while this node leads
   */
  async stillLeader(action) {
    const leading = await this.ctx.verifyLeader();
    if (!leading || !this.active) {
      this.log.warn({ action }, 'not the cluster leader any more; skipped');
    }

    return leading && this.active;
  }

  /**
   * Appends an event about the orchestrator.
   *
   * @param {string} type - The event type
   * @param {Record<string, unknown>} data - The event's data
   * @returns {Promise<void>}
   */
  async #append(type, data) {
    await this.services.eventsLog.append(type, {
      subject: { kind: 'orchestrator', id: this.nodeId },
      data: { orchestratorId: this.id, ...data },
    });
  }

  /**
   * Moves to another state and records the change.
   *
   * @param {OrchestratorState} next - The new state
   * @param {Record<string, unknown>} [extra] - More data for the event
   * @returns {Promise<void>}
   */
  async setState(next, extra = {}) {
    if (next === this.state) {
      return;
    }

    const previous = this.state;
    this.state = next;
    this.stateSince = this.clock.now();
    await this.#append('orchestrator.state', {
      state: next,
      previous,
      nodeId: this.nodeId,
      provider: this.session?.provider ?? null,
      model: this.session?.model ?? null,
      effort: this.session?.effort ?? null,
      mode: this.session?.mode ?? null,
      accountId: this.session?.accountId ?? null,
      ...extra,
    });
  }

  /**
   * Raises an alert for the humans.
   *
   * @param {string} kind - The alert's kind
   * @param {'info' | 'warn' | 'error'} level - How bad it is
   * @param {string} text - What to tell them
   * @param {{ broadcast?: boolean }} [options] - Send it to every channel
   * whatever the progress level
   * @returns {Promise<void>}
   */
  async alert(kind, level, text, options = {}) {
    await this.#append('alert', {
      level,
      kind,
      text,
      ...(options.broadcast && { broadcast: true }),
    });
  }

  /**
   * Raises a guard's alert.
   *
   * @param {Extract<GuardAction, { type: 'alert' }>} action - The alert
   * @returns {Promise<void>}
   */
  async raise({ kind, level, text, broadcast }) {
    await this.alert(kind, level, text, { broadcast });
  }

  /**
   * Writes the usage-limit pause where the status and the chat auto-reply read
   * it, when it started, changed or ended; with several orchestrators, only
   * while all of them are paused.
   *
   * @returns {Promise<void>}
   */
  async publishUsageLimit() {
    await this.coordinator.publishUsageLimit();
  }

  /**
   * Appends an `orchestrator.restarted` event with why and by whom.
   *
   * @param {string} reason - Why it restarted
   * @param {string} by - Who restarted it
   * @returns {Promise<void>}
   */
  async logRestart(reason, by) {
    await this.#append('orchestrator.restarted', { reason, by });
  }

  /**
   * Appends an `orchestrator.nudged` event.
   *
   * @param {Record<string, unknown>} data - Why, and the jobs it listed
   * @returns {Promise<void>}
   */
  async logNudge(data) {
    await this.#append('orchestrator.nudged', data);
  }
}
