import { conflict, unavailable } from '#core/errors.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';
import { cooldownUntil } from '#providers/limits.mjs';
import {
  newestWindows,
  readWrittenWindows,
} from '#providers/usage-windows.mjs';

import { STARTING_GRACE_MS } from './constants.mjs';
import { initialGuardState, usageLimitedOf } from './guard.mjs';
import { settingsFor } from './instances.mjs';
import {
  activeTarget,
  directRoute,
  fallbackRefusal,
  mayWork,
} from './provider-route.mjs';
import { SignInWatch } from './sign-in.mjs';

/** @import { Logger } from 'pino' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Clock } from '#core/types.d.ts' */
/**
 * @import {
 *   ObservedWindow,
 *   ProviderAdapter,
 *   UsageEntry,
 *   UsageLimit,
 * } from '#providers/types.d.ts'
 */
/** @import { Services } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Coordinator } from './coordinator.mjs' */
/** @import { ProviderRoute } from './failover-types.d.ts' */
/**
 * @import {
 *   DecidedApproval,
 *   GuardAction,
 *   CoordinatedMember,
 *   GuardResult,
 *   GuardState,
 *   MemberHealth,
 *   Observation,
 *   OrchestratorIdentity,
 *   OrchestratorState,
 *   PaneView,
 *   PendingWork,
 *   Session,
 *   UsageToday,
 * } from './types.d.ts'
 */

const sessionLocks = createKeyedLocks();

/**
 * The state the controller and its tmux and headless drivers share, and the
 * small operations on it. One instance per controller; the drivers get it
 * explicitly.
 */
export class OrchestratorRuntime {
  /** @type {OrchestratorState} */
  state = 'stopped';

  /** @type {Session | null} */
  session = null;

  /** Where it runs instead of on the configured provider, during an outage. */
  route = directRoute();

  /** This node runs the controller: it is the leader and the module started. */
  active = false;

  manualStop = false;

  launches = 0;

  /** @type {string | null} */
  lastError = null;

  /**
   * Unsent text that holds an account change.
   *
   * @type {{ since: number, alerted: boolean } | null}
   */
  draftWait = null;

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
    this.signIn = new SignInWatch(this);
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
    return activeTarget(this, settings);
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
    const route = await this.kvGet(this.#routeKey);
    this.route = route ?? directRoute();
  }

  /** CLIs and their logins are the node's own, and so is the choice. */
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
   * Whether work may go to the session now: this node leads, and a fallback
   * provider still has its access.
   *
   * @param {string} action - What is about to happen, for the log
   * @returns {Promise<boolean>} True when it may
   */
  async maySend(action) {
    const leading = await this.stillLeader(action);

    return leading && mayWork(this);
  }

  /**
   * Refuses to start a session off the leading node, or on a fallback that lost
   * its access.
   *
   * @returns {Promise<void>}
   */
  async ensureMayStart() {
    const leading = await this.stillLeader('starting the orchestrator session');
    if (!leading) {
      throw unavailable('this node no longer leads the cluster');
    }
    const refusal = await fallbackRefusal(this);
    if (refusal) {
      throw conflict(`the fallback cannot start: ${refusal}`);
    }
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

    if (next === 'starting') {
      // What the last session waited for or failed on says nothing now.
      this.lastError = null;
      this.lastObservation = { ...this.lastObservation, screen: null };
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
   * Publish the observed state after deliveries have settled.
   * @param {PaneView} view - Captured controls
   * @param {GuardResult} result - Guard pass
   */
  async publishState(view, result) {
    const starting =
      this.state === 'starting' &&
      !view.busy &&
      !view.ready &&
      result.idleMs < STARTING_GRACE_MS;
    if (this.guard.wakeReason === 'nudge pending submit') {
      await this.setState('nudge pending submit');
      return;
    }
    const status =
      result.status === 'nudge pending submit' ? 'idle' : result.status;
    const reason = status === 'needs_login' ? this.lastError : null;
    await this.setState(starting ? 'starting' : status, {
      ...(reason && { reason }),
    });
  }

  /**
   * Raises an alert for the humans.
   *
   * @param {string} kind - The alert's kind
   * @param {'info' | 'warn' | 'error'} level - How bad it is
   * @param {string} text - What to tell them
   * @param {{ broadcast?: boolean,details?:Record<string,unknown>,severity?:'success'|'warning' }} [options] - Send it to every channel
   * whatever the progress level, and how the dashboard shows it
   * @returns {Promise<void>}
   */
  async alert(kind, level, text, options = {}) {
    await this.#append('alert', {
      level,
      kind,
      text,
      ...(options.details && { details: options.details }),
      ...(options.broadcast && { broadcast: true }),
      ...(options.severity && { severity: options.severity }),
    });
  }

  /**
   * Raises a guard's alert.
   *
   * @param {Extract<GuardAction, { type: 'alert' }>} action - The alert
   * @returns {Promise<void>}
   */
  async raise({ kind, level, text, broadcast, details }) {
    await this.alert(kind, level, text, { broadcast, details });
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

  /**
   * Blames the account a turn failed on: cooled down until the reset on a
   * usage limit, else its last error.
   *
   * @param {string} accountId - The account
   * @param {string} error - The error
   * @param {UsageLimit | null} limit - The usage limit it is, if any
   * @param {import('#services/types.d.ts').AccountFailure} [failure] - What kind
   * of error it is, unless its text tells
   * @returns {Promise<void>}
   */
  async blameAccount(accountId, error, limit, failure) {
    const { accounts } = this.services;
    if (limit) {
      await accounts.setCooldown(accountId, {
        until: cooldownUntil(limit, this.clock.now()),
        error,
      });
    } else {
      await accounts.setError(accountId, error, failure);
    }
  }

  /**
   * Records the orchestrator's token usage.
   *
   * @param {UsageEntry[]} entries - The usage
   * @param
   * {{ provider: string, accountId: string | null, model: string | null, effort?: Session['effort'] }}
   * source - Where it ran; `model` applies when an entry has none
   * @returns {Promise<void>}
   */
  async recordUsage(entries, source) {
    for (const entry of entries) {
      await this.services.usage.record({
        provider: source.provider,
        accountId: source.accountId,
        model: entry.model ?? source.model,
        effort: source.effort ?? this.session?.effort,
        role: 'orchestrator',
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        cacheReadTokens: entry.cacheReadTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        reasoningTokens: entry.reasoningTokens,
        costUsd: entry.costUsd,
      });
    }

    await this.services.usage.noteDefaultRun(source, entries);
    await this.#countToday(entries);
  }

  /**
   * Adds usage to this orchestrator's tally of the day (UTC), which its status
   * shows: the usage table has no column that tells orchestrators apart.
   *
   * @param {UsageEntry[]} entries - The usage
   * @returns {Promise<void>}
   */
  async #countToday(entries) {
    if (entries.length === 0) {
      return;
    }

    const day = new Date(this.clock.now()).toISOString().slice(0, 10);
    const saved = await this.kvGet('usageToday');
    /** @type {UsageToday} */
    const tally =
      saved?.day === day
        ? saved
        : { day, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    for (const entry of entries) {
      tally.inputTokens += entry.inputTokens ?? 0;
      tally.outputTokens += entry.outputTokens ?? 0;
      tally.costUsd += entry.costUsd ?? 0;
    }

    await this.kvSet('usageToday', tally);
  }

  /**
   * This orchestrator's usage today (UTC).
   *
   * @returns {Promise<UsageToday>} The tally, zero before its first turn
   */
  async usageToday() {
    const day = new Date(this.clock.now()).toISOString().slice(0, 10);
    const saved = await this.kvGet('usageToday');

    return saved?.day === day
      ? saved
      : { day, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  }

  /**
   * Records the usage windows the orchestrator's provider reported in its
   * stream and, given the session's environment, wrote to its own files. Best
   * effort: a failure here must not fail the turn or the guard tick.
   *
   * @param {ObservedWindow[]} reported - The windows the stream reported
   * @param
   * {{ adapter: ProviderAdapter, accountId: string | null, env?: Record<string, string>, since?: number }}
   * source - The provider, the account, where its CLI writes, and since when
   * what it wrote is this session's
   * @returns {Promise<void>}
   */
  async recordWindows(reported, { adapter, accountId, env, since = 0 }) {
    // Without an environment the stream's windows are all there is.
    const written = await readWrittenWindows(env ? adapter : null, env ?? {});
    const windows = newestWindows(
      reported,
      written.filter(window => window.observedAt >= since)
    );
    if (windows.length === 0) {
      return;
    }

    try {
      await this.services.usageWindows.record({
        provider: adapter.id,
        accountId,
        windows,
      });
    } catch (error) {
      this.log.warn({ err: error }, 'could not record usage windows');
    }
  }

  /**
   * Records what a headless turn spent and the usage windows it reported.
   *
   * @param {UsageEntry[]} entries - The usage
   * @param {ObservedWindow[]} windows - The usage windows
   * @param
   * {{ adapter: ProviderAdapter, accountId: string | null, model: string | null, effort?: Session['effort'] }}
   * source - Where it ran; `model` applies when an entry has none
   * @returns {Promise<void>}
   */
  async recordTurn(entries, windows, { adapter, ...ran }) {
    await this.recordUsage(entries, { provider: adapter.id, ...ran });
    const { accountId } = ran;
    await this.recordWindows(windows, { adapter, accountId });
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
    await this.services.kv.set(this.kv, 'guard', this.guard, {
      encrypt: Boolean(this.guard.outstanding),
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
   * Keeps what the last guard pass saw, for the status.
   *
   * @param {number} idleMs - How long the agent has been idle
   * @param {PendingWork} pending - The waiting work
   * @param {{ busy: boolean, dialog: boolean }} pane - What the pane showed
   * @returns {void}
   */
  observe(idleMs, pending, pane) {
    this.lastObservation = {
      ...pane,
      screen: this.guard.screen?.kind ?? null,
      idleMs,
      pending: {
        requests: pending.requests.length,
        jobs: pending.jobs.length,
        approvals: pending.approvals.length,
      },
    };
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
}
