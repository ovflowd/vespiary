import { START_BACKOFF_MS } from './constants.mjs';
import { holdsWakes } from './guard.mjs';
import { wakePrompt } from './headless.mjs';
import {
  claimMessage,
  enqueueMessage,
  finishMessage,
  queuedMessages,
  releaseMessage,
} from './wake-events.mjs';

/** @import { HeadlessDriver } from './headless-driver.mjs' */
/** @import { Delivery, Message } from './wake-events.mjs' */
/** @import { GuardAction, GuardResult, GuardState, TurnResult } from './types.d.ts' */

/**
 * @typedef {{action:Extract<GuardAction,{type:'nudge'|'heartbeat'}>, planned:GuardState}} GuardWake
 * @typedef {GuardWake | Delivery} Wake
 */

/** Schedules guard passes and confirms only turns accepted by the provider. */
export class HeadlessWake {
  /** @type {NodeJS.Timeout | undefined} */
  #timer;

  #pending = false;
  #failures = 0;
  #retryAt = 0;

  /**
   * @param {HeadlessDriver} driver - Session driver
   * @param {number} delay - Event debounce interval
   */
  constructor(driver, delay) {
    this.driver = driver;
    this.delay = delay;
  }

  /** Stop the timer without touching the durable queue. */
  halt() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pending = false;
  }

  /** Let a running turn finish before gathering work again. */
  schedule() {
    const { runtime, running } = this.driver;
    if (!runtime.active || runtime.session?.mode !== 'headless') {
      return;
    }
    this.#pending = true;
    if (running || this.#timer) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#flush();
    }, this.delay);
    this.#timer.unref();
  }

  /** Observe the session again after debounce, under the session lock. */
  async #flush() {
    const { runtime } = this.driver;
    try {
      await runtime.serial(async () => {
        if (runtime.active && !runtime.manualStop && !this.driver.running) {
          this.#pending = false;
          await this.driver.tick();
        }
      });
    } catch (err) {
      runtime.log.error({ err }, 'headless wake failed');
    }
  }

  /** @param {Message} message - A direct line to persist before acknowledging */
  async enqueue(message) {
    await enqueueMessage(this.driver.runtime, message);
    this.schedule();
  }

  /** Check for messages left by the previous session and events during a turn.
   * @param {string} reason - What triggered the completed turn
   */
  async resume(reason) {
    const { runtime } = this.driver;
    if (!this.#pending && (reason === 'manual' || reason === 'start')) {
      const queued = await queuedMessages(runtime);
      this.#pending = queued.length > 0;
    }
    if (this.#pending) {
      this.schedule();
    }
  }

  /** @param {boolean} limited - Last turn refused for usage
   * @returns {Promise<boolean>} Whether a direct message took this turn */
  async deliver(limited) {
    const { runtime } = this.driver;
    if (limited || holdsWakes(runtime.guard.usageLimit, runtime.clock.now())) {
      return false;
    }
    const delivery = await claimMessage(runtime);
    if (!delivery) {
      return false;
    }
    const { line, requestKey } = delivery.message;
    this.driver.startTurn(
      requestKey ? wakePrompt([line]) : line,
      'manual',
      delivery
    );
    return true;
  }

  /**
   * Keep delivery receipts private to the planned turn, even when a periodic
   * guard save runs before the provider starts.
   * @param {GuardResult} result - Observations and tentative wake
   */
  observe(result) {
    const { runtime } = this.driver;
    const sending = result.actions.some(
      action => action.type === 'nudge' || action.type === 'heartbeat'
    );
    if (!sending) {
      runtime.guard = result.state;
    } else {
      runtime.guard.alerts = result.state.alerts;
      runtime.guard.waitingSince = result.state.waitingSince;
      runtime.guard.wakeReason =
        this.#retryAt > runtime.clock.now() ? 'retry backoff' : null;
      if (!result.state.usageLimit) {
        runtime.guard.usageLimit = null;
      }
    }
  }

  /** @param {GuardAction} action - Candidate guard action */
  due(action) {
    return (
      action.type === 'alert' ||
      this.driver.runtime.clock.now() >= this.#retryAt
    );
  }

  /**
   * Confirm before usage accounting, so failure there cannot replay a turn.
   * @param {Wake | undefined} wake - Outstanding delivery, if any
   * @param {(confirm:(result:TurnResult)=>Promise<void>)=>Promise<TurnResult|null>} run - Run one turn
   */
  async run(wake, run) {
    let settled = false;
    try {
      const result = await run(async turn => {
        if (wake) {
          settled = true;
          await this.#settle(wake, turn.error ? 'failed' : 'sent');
        }
      });
      if (!result && wake) {
        settled = true;
        await this.#settle(wake, 'skipped');
      }
      return result;
    } finally {
      if (wake && !settled) {
        await this.#settle(wake, 'failed');
      }
    }
  }

  /**
   * @param {Wake} wake - Work named in the provider prompt
   * @param {'sent'|'skipped'|'failed'} outcome - Provider outcome
   */
  async #settle(wake, outcome) {
    const { runtime } = this.driver;
    if ('message' in wake) {
      if (outcome === 'skipped') {
        await releaseMessage(runtime, wake);
      } else {
        await finishMessage(runtime, wake, outcome === 'sent');
      }
      return;
    }
    if (outcome !== 'sent') {
      if (outcome === 'failed') {
        const index = Math.min(++this.#failures, START_BACKOFF_MS.length - 1);
        this.#retryAt = runtime.clock.now() + START_BACKOFF_MS[index];
      }
      return;
    }
    this.#failures = 0;
    this.#retryAt = 0;
    const { action, planned } = wake;
    const now = runtime.clock.now();
    for (const [key, at] of Object.entries(planned.deliveredAt)) {
      if (at !== runtime.guard.deliveredAt[key]) {
        planned.deliveredAt[key] = now;
      }
    }
    runtime.guard = {
      ...planned,
      signature: runtime.guard.signature,
      lastActivityAt: now,
      nudgesInRow: 0,
      awaitingSince: null,
      waitingSince: {},
    };
    if (action.type === 'nudge') {
      runtime.guard.lastNudgeAt = now;
      for (const ref of action.approvalRefs) {
        runtime.decidedApprovals.delete(ref);
      }
    } else {
      runtime.guard.lastHeartbeatAt = now;
    }
    await runtime.saveGuard();
    await runtime.logNudge({
      reason: action.type === 'nudge' ? 'work' : 'heartbeat',
      jobIds: action.type === 'nudge' ? action.jobIds : [],
    });
  }
}
