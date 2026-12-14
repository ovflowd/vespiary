import { createKeyedLocks } from '#core/schedule.mjs';

import { APPROVAL_MEMORY_MS, KV } from './constants.mjs';
import { initialGuardState } from './guard.mjs';

/** @import { Logger } from 'pino' */
/** @import { Clock } from '#core/types.d.ts' */
/** @import { ProviderAdapter, UsageEntry } from '#providers/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   DecidedApproval,
 *   GuardState,
 *   Observation,
 *   OrchestratorState,
 *   PendingWork,
 *   Session,
 * } from './types.d.ts'
 */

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

  /** @type {Observation} */
  lastObservation = {
    busy: false,
    dialog: false,
    idleMs: 0,
    pending: { requests: 0, jobs: 0, approvals: 0 },
  };

  /** @type {Map<string, DecidedApproval>} */
  decidedApprovals = new Map();

  #locks = createKeyedLocks();

  #guardSaved = '';

  /**
   * Creates the runtime of one controller.
   *
   * @param {object} deps - What the runtime works with
   * @param {ModuleContext} deps.ctx - The module context
   * @param {(id: string) => ProviderAdapter} deps.getProvider - Looks up a
   * provider adapter
   */
  constructor({ ctx, getProvider }) {
    /** @type {ModuleContext} */
    this.ctx = ctx;
    /** @type {Services} */
    this.services = ctx.services;
    /** @type {string} */
    this.nodeId = ctx.nodeId;
    /** @type {Clock} */
    this.clock = ctx.clock;
    this.getProvider = getProvider;
    /** @type {Logger} */
    this.log = ctx.log.child({ component: 'orchestrator' });
    this.stateSince = ctx.clock.now();
    /** @type {GuardState} */
    this.guard = initialGuardState(ctx.clock.now());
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
    return this.#locks.run('session', fn);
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
    if (!leading) {
      this.log.warn({ action }, 'not the cluster leader any more; skipped');
    }

    return leading;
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
      data,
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
      mode: this.session?.mode ?? null,
      ...extra,
    });
  }

  /**
   * Raises an alert for the humans.
   *
   * @param {string} kind - The alert's kind
   * @param {'info' | 'warn' | 'error'} level - How bad it is
   * @param {string} text - What to tell them
   * @returns {Promise<void>}
   */
  async alert(kind, level, text) {
    await this.#append('alert', { level, kind, text });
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
        role: 'orchestrator',
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        cacheReadTokens: entry.cacheReadTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        reasoningTokens: entry.reasoningTokens,
        costUsd: entry.costUsd,
      });
    }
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

    this.#guardSaved = json;
    await this.services.kv.set(KV, 'guard', this.guard);
  }

  /**
   * The work waiting for the orchestrator: unanswered requests, unacknowledged
   * jobs and the approvals it asked for that were decided (forgotten after a
   * while).
   *
   * @returns {Promise<PendingWork>} The waiting work
   */
  async gatherPending() {
    const requests = await this.services.requests.unanswered(0);
    const jobs = await this.services.jobs.unacked({ limit: 50 });
    const now = this.clock.now();
    for (const [ref, approval] of this.decidedApprovals) {
      if (now - approval.at > APPROVAL_MEMORY_MS) {
        this.decidedApprovals.delete(ref);
      }
    }

    return {
      requests: requests.map(request => ({
        id: request.id,
        from: request.fromLabel,
        title: request.title,
      })),
      jobs: jobs.map(job => ({
        id: job.id,
        state: job.state,
        title: job.title,
      })),
      approvals: this.decidedApprovals
        .values()
        .map(({ ref, state, summary }) => ({ ref, state, summary }))
        .toArray(),
    };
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
      idleMs,
      pending: {
        requests: pending.requests.length,
        jobs: pending.jobs.length,
        approvals: pending.approvals.length,
      },
    };
  }

  /**
   * This node's name, for the resume prompt.
   *
   * @returns {Promise<string>} The registered name, else the configured one,
   * else the id
   */
  async nodeName() {
    try {
      const node = await this.services.nodes.get(this.nodeId);

      return node.name;
    } catch {
      return this.ctx.config.cluster.nodeName || this.nodeId;
    }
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

    const previous = await this.services.kv.get(KV, 'node');
    if (previous && previous !== this.nodeId) {
      return `of a leader failover from node ${previous}`;
    }

    return 'the Vespiary daemon started';
  }
}
