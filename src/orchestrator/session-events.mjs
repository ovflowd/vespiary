import { STARTING_GRACE_MS } from './constants.mjs';
import { usageLimitedOf } from './guard.mjs';
import { SessionState } from './session-state.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/**
 * @import {
 *   GuardAction,
 *   CoordinatedMember,
 *   GuardResult,
 *   MemberHealth,
 *   Observation,
 *   OrchestratorState,
 *   PaneView,
 *   PendingWork,
 * } from './types.d.ts'
 */

export const SessionEvents = class SessionEvents extends SessionState {
  /** @type {OrchestratorState} */
  state = 'stopped';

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
   * Appends an event about the orchestrator.
   *
   * @param {string} type - The event type
   * @param {Record<string, unknown>} data - The event's data
   * @returns {Promise<VespiaryEvent>} The persisted event
   */
  #append(type, data) {
    return this.services.eventsLog.append(type, {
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
   * Provides a cursor for following a queued terminal nudge's outcome.
   * @param {string} by - The sender
   * @returns {Promise<number>} The event id used as the receipt
   */
  async logQueuedNudge(by) {
    const event = await this.#append('orchestrator.nudge_queued', { by });
    return event.id;
  }
};
