import { TURN_ALERT_MS } from './constants.mjs';
import { endAlerts } from './start-backoff.mjs';

/** @import { TurnResult } from './types.d.ts' */

/** The alert about a turn that runs long. */
const LONG_TURN = 'orchestrator.blocked';

/**
 * Ends the alert about a child that would not stop once it is gone.
 * @param {Promise<TurnResult | null>} turn - The turn it runs
 * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Session owner
 * @param {string} kind - The alert's kind
 */
const endOnExit = async (turn, runtime, kind) => {
  try {
    await turn;
    await endAlerts(runtime, kind, 'The old session ended');
  } catch (err) {
    runtime.log.warn({ err }, 'could not end the alert');
  }
};

/**
 * Why a stopped session may still run.
 *
 * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Session owner
 * @returns {string} The reason, with the current time
 */
const notConfirmedDead = runtime =>
  `old session not confirmed dead since ${new Date(runtime.clock.now()).toISOString().slice(11, 16)} UTC`;

/** Tracks a single turn until close, even after its caller stops waiting. */
export class HeadlessTermination {
  controller = new AbortController();

  /** @type {number | undefined} */
  #pid;

  uncertain = false;

  /** @type {string | null} */
  error = null;

  /** @type {number | null} When the turn started. */
  startedAt = null;

  #reportedLong = false;

  /** @param {boolean} running - Whether a turn is preparing or running */
  halt(running) {
    if (running) {
      this.uncertain = true;
      this.controller.abort();
    }
  }

  /** @param {number} [pid] - Child whose exit is unconfirmed */
  mark = pid => {
    this.#pid = pid;
    this.uncertain = true;
  };

  /**
   * Bound the caller's wait without resolving the underlying turn.
   * @param {Promise<TurnResult | null> | null} turn - The running turn
   * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Session owner
   * @returns {Promise<boolean>} Whether the turn ended before the deadline
   */
  async wait(turn, runtime) {
    if (!turn || this.error) {
      return !turn;
    }
    this.uncertain = true;
    this.error = notConfirmedDead(runtime);
    const deadline = Promise.withResolvers();
    const timer = setTimeout(() => deadline.resolve(false), 30_000);
    try {
      const completed = (async () => {
        await turn;
        return true;
      })();
      const stopped = await Promise.race([completed, deadline.promise]);
      if (stopped) {
        return true;
      }
    } finally {
      clearTimeout(timer);
    }
    const target = this.#pid ? `pid ${this.#pid}` : 'headless process';
    this.error = `termination failed: ${target} still alive. ${this.error}. Confirm the process is gone, then run vespiary orchestrator restart.`;
    const kind = 'orchestrator.termination_failed';
    await runtime.alert(kind, 'warn', this.error);
    void endOnExit(turn, runtime, kind);
    return false;
  }

  /**
   * Ends the alert about a long turn, and reports a command that outlived this
   * one. The CLI itself is gone, so the next session can start. After a turn
   * that ended by itself the command may run on purpose, so only a stopped turn
   * raises an alert.
   * @param {TurnResult} result - How the turn ended
   * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Session owner
   */
  async ended({ leftover }, runtime) {
    // An earlier daemon may have raised it.
    await endAlerts(runtime, LONG_TURN, 'The turn ended').catch(err =>
      runtime.log.warn({ err }, 'could not end the alert')
    );
    if (!leftover) {
      return;
    }
    if (!this.uncertain) {
      runtime.log.warn('a command held the output of an ended headless turn');
      return;
    }
    try {
      await runtime.alert(
        'orchestrator.probe_indeterminate',
        'warn',
        `${notConfirmedDead(runtime)}: the headless turn was stopped, but a command it started may still run on node ${runtime.nodeId}. Find it and end it.`
      );
    } catch (err) {
      runtime.log.error({ err }, 'headless leftover alert failed');
    }
  }

  /**
   * A guard pass while the turn runs. One that runs long raises one alert:
   * every wake and message waits for it, and it may be stuck.
   * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Session owner
   */
  async observe(runtime) {
    runtime.lastObservation = { ...runtime.lastObservation, busy: true };
    const ranMs = runtime.clock.now() - (this.startedAt ?? Infinity);
    if (this.#reportedLong || ranMs < TURN_ALERT_MS) {
      return;
    }
    await runtime.alert(
      LONG_TURN,
      'warn',
      `Orchestrator ${runtime.id}: a turn has been running for ${TURN_ALERT_MS / 60_000} min and new messages wait. Restart it if it is stuck.`
    );
    this.#reportedLong = true;
  }
}
