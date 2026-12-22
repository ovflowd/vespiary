import { createKeyedLocks } from '#core/schedule.mjs';
import { cooldownUntil } from '#providers/limits.mjs';
import {
  newestWindows,
  readWrittenWindows,
} from '#providers/usage-windows.mjs';

import { initialGuardState, usageLimitedOf } from './guard.mjs';
import { settingsFor } from './instances.mjs';
import { loginStamp } from './login-stamp.mjs';

/** @import { Logger } from 'pino' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Clock } from '#core/types.d.ts' */
/**
 * @import {
 *   ObservedWindow,
 *   ProviderAdapter,
 *   SetupScreen,
 *   UsageEntry,
 *   UsageLimit,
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
   * A new login of the session's own account seen on its sign-in screen, kept
   * until a later pass confirms the screen outlived it.
   *
   * @type {{ startedAt: number, stamp: number } | null}
   */
  #newLogin = null;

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
    const { provider, model, effort, mode, account, accountFailover } =
      this.session;
    return {
      ...settings,
      account: account ?? null,
      accountFailover:
        provider === settings.provider && account === settings.account
          ? settings.accountFailover
          : accountFailover,
      provider,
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
   * @param {{ broadcast?: boolean,details?:Record<string,unknown> }} [options] - Send it to every channel
   * whatever the progress level
   * @returns {Promise<void>}
   */
  async alert(kind, level, text, options = {}) {
    await this.#append('alert', {
      level,
      kind,
      text,
      ...(options.details && { details: options.details }),
      ...(options.broadcast && { broadcast: true }),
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
   * @returns {Promise<void>}
   */
  async blameAccount(accountId, error, limit) {
    const { accounts } = this.services;
    if (limit) {
      await accounts.setCooldown(accountId, {
        until: cooldownUntil(limit, this.clock.now()),
        error,
      });
    } else {
      await accounts.setError(accountId, error);
    }
  }

  /**
   * Records the orchestrator's token usage.
   *
   * @param {UsageEntry[]} entries - The usage
   * @param
   * {{ provider: string, accountId: string | null, model: string | null }}
   * source - Where it ran; `model` applies when an entry has none
   * @returns {Promise<void>}
   */
  async recordUsage(entries, source) {
    for (const entry of entries) {
      await this.services.usage.record({
        provider: source.provider,
        accountId: source.accountId,
        model: entry.model ?? source.model,
        effort: this.session?.effort,
        role: 'orchestrator',
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        cacheReadTokens: entry.cacheReadTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        reasoningTokens: entry.reasoningTokens,
        costUsd: entry.costUsd,
      });
    }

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
   * {{ adapter: ProviderAdapter, accountId: string | null, model: string | null }}
   * source - Where it ran; `model` applies when an entry has none
   * @returns {Promise<void>}
   */
  async recordTurn(entries, windows, { adapter, accountId, model }) {
    await this.recordUsage(entries, {
      provider: adapter.id,
      accountId,
      model,
    });
    await this.recordWindows(windows, { adapter, accountId });
  }

  /**
   * Whether a session waiting on its CLI's sign-in screen would get past it
   * with a restart. Without an account: an enabled one of its provider (the
   * pinned one, when the settings pin one) is signed in and not cooling down
   * on a usage limit; a `cli_login` account counts only once its login files
   * exist, as `vespiary accounts add --cli-login` enables it before anyone
   * signs in. With an account: it is a `cli_login` one whose login was written
   * after the session started, as the CLI reads it only when it starts, and
   * the sign-in screen still showed on a later pass: someone who signs in
   * inside the attached pane writes the same file, and the screen is gone by
   * then, so their session is not restarted under them. A session whose own
   * account was disabled or deleted since counts as one without an account,
   * as a restart picks another. Read without marking an account used, unlike
   * the pick a session makes.
   *
   * @param {Session} session - The running session
   * @param {SetupScreen | null} screen - The screen its pane shows
   * @returns {Promise<boolean>} True when a restart would pick up a login
   */
  async accountReady(session, screen) {
    if (screen !== 'login') {
      this.#newLogin = null;

      return false;
    }

    const adapter = this.getProvider(session.provider);
    const accounts = await this.services.accounts.list({
      provider: session.provider,
      enabled: true,
    });
    const own = accounts.find(account => account.id === session.accountId);
    if (own) {
      if (own.authKind !== 'cli_login') {
        return false;
      }

      const stamp = await loginStamp(this.ctx.paths.home, adapter, own);
      if (stamp === null || stamp <= session.startedAt) {
        return false;
      }

      const seen =
        this.#newLogin?.startedAt === session.startedAt &&
        this.#newLogin.stamp === stamp;
      this.#newLogin = { startedAt: session.startedAt, stamp };

      return seen;
    }

    const settings = await this.orchestratorSettings();
    const now = this.clock.now();
    const usable = accounts.filter(
      account =>
        (!settings.account || account.id === settings.account) &&
        (account.cooldownUntil === null || account.cooldownUntil <= now)
    );
    for (const account of usable) {
      const stamp = await loginStamp(this.ctx.paths.home, adapter, account);
      if (stamp !== null) {
        return true;
      }
    }

    return false;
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
