import { createKeyedLocks } from '#core/schedule.mjs';

import { initialGuardState } from './guard.mjs';
import { settingsFor } from './instances.mjs';
import { holdTyped } from './message-queue.mjs';
import { directRoute } from './provider-route.mjs';

/** @import { Logger } from 'pino' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Clock } from '#core/types.d.ts' */
/** @import { ProviderAdapter } from '#providers/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Coordinator } from './coordinator.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { ProviderRoute } from './failover-types.d.ts' */
/**
 * @import {
 *   DecidedApproval,
 *   GuardState,
 *   OrchestratorIdentity,
 *   PendingWork,
 *   Session,
 * } from './types.d.ts'
 */

const sessionLocks = createKeyedLocks();

export const SessionState = class SessionState {
  /** @type {Session | null} */
  session = null;

  /** Where it runs instead of on the configured provider, during an outage. */
  route = directRoute();

  /** This node runs the controller: it is the leader and the module started. */
  active = false;

  manualStop = false;

  launches = 0;

  /**
   * Unsent text that holds an account change.
   *
   * @type {{ since: number, alerted: boolean } | null}
   */
  draftWait = null;

  /** @type {Map<string, DecidedApproval>} */
  decidedApprovals = new Map();

  lastDetectedDecision = '';

  #guardSaved = '';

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
      const self = /** @type {unknown} */ (this);
      await holdTyped(/** @type {OrchestratorRuntime} */ (self));
    }

    const stoppedFlag = await this.kvGet('manualStop');
    this.manualStop = Boolean(stoppedFlag);
    const route = await this.kvGet(this.#routeKey);
    this.route = route ?? directRoute();
  }

  /**
   * CLIs and their logins are the node's own, and so is the choice.
   *
   * @returns {string} The persisted route key scoped to this node.
   */
  get #routeKey() {
    return `route:${this.nodeId}`;
  }

  /**
   * Records where the next session runs. Only call it while none does, so
   * that a pane found after a daemon restart is the route's.
   *
   * @param {ProviderRoute} route - The route
   * @returns {Promise<void>}
   */
  async setRoute(route) {
    this.route = route;
    await this.kvSet(this.#routeKey, route);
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
   * Saves the guard state when it changed since the last save.
   *
   * @returns {Promise<void>}
   */
  async saveGuard() {
    const json = JSON.stringify(this.guard);
    if (json === this.#guardSaved) {
      return;
    }

    // Both direct and queued delivery can retain exact composer contents.
    const { outstanding, typed } = this.guard;
    await this.services.kv.set(this.kv, 'guard', this.guard, {
      encrypt: Boolean(outstanding || typed),
    });
    this.#guardSaved = json;
  }

  /**
   * The work waiting for the orchestrator: unanswered requests, unacknowledged
   * jobs and the approvals it asked for that were decided but not yet delivered.
   *
   * @returns {Promise<PendingWork>} The waiting work
   */
  async gatherPending() {
    const now = this.clock.now();
    const requests = await this.services.requests.unanswered(0);
    const jobs = await this.services.jobs.unacked({ limit: 50 });
    const answers = await this.services.approvals.decisionAnswers(
      this.identity.actor
    );
    const creators = new Map(jobs.map(job => [job.id, job.createdBy]));
    const all = {
      requests: requests.map(request => ({
        id: request.id,
        revision: request.revision,
        ageMs: now - request.updatedAt,
        title: request.title,
      })),
      jobs: jobs.map(job => ({
        id: job.id,
        state: job.state,
        title: job.title,
      })),
      approvals: [
        ...answers,
        ...this.decidedApprovals
          .values()
          .map(({ ref, state, summary }) => ({ ref, state, summary })),
      ],
    };

    return this.coordinator.share(this.id, all, creators);
  }

  /**
   * Why a session is starting now.
   *
   * @returns {Promise<string>} The reason, for the resume prompt
   */
  async startReason() {
    if (this.launches > 0) {
      return 'its session ended (exit or crash)';
    }

    const previous = await this.kvGet('node');
    if (previous && previous !== this.nodeId) {
      return `of a leader failover from node ${previous}`;
    }

    return 'the Vespiary daemon started';
  }
};
