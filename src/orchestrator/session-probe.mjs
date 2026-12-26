import { TICK_MS } from './constants.mjs';
import { endAlerts } from './start-backoff.mjs';

/** @import { HeadlessDriver } from './headless-driver.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { Tmux, TmuxProbe } from './types.d.ts' */

/** @type {TmuxProbe} */
const UNKNOWN = { state: 'unknown' };

/** Tracks one orchestrator's unresolved liveness check across start attempts. */
export class SessionProbe {
  /** @type {{since:number, retryAt:number, delay:number, alerted:boolean, error:string} | null} */
  #uncertain = null;

  /** An earlier run may have raised one, so the first answer ends it too. */
  #alerted = true;

  /**
   * @param {OrchestratorRuntime} runtime - The session owner
   * @param {HeadlessDriver} headless - The local turn
   * @param {Tmux} tmux - The persistent session
   * @param {number} [probeAlertMs] - How long to wait before alerting
   */
  constructor(runtime, headless, tmux, probeAlertMs = 3 * 60_000) {
    this.runtime = runtime;
    this.headless = headless;
    this.tmux = tmux;
    this.probeAlertMs = probeAlertMs;
  }

  /**
   * The diagnostic shown until a conclusive check.
   *
   * @returns {string | undefined}
   * The headless termination error or the active probe diagnostic, if any.
   */
  get error() {
    return this.headless.termination.error ?? this.#uncertain?.error;
  }

  /**
   * Wait outside the session lock so guard passes can observe a stuck child.
   * @param {() => Promise<void>} replace - Replace the session under the lock
   */
  async restart(replace) {
    const { runtime, headless } = this;
    const pending = await runtime.serial(async () => {
      const current = await this.check();
      if (current.state === 'unknown') {
        return;
      }
      if (current.state === 'headless') {
        return { session: runtime.session, stopped: headless.abort() };
      }
      await replace();
    });

    if (pending) {
      const stopped = await pending.stopped;
      if (!stopped) {
        return;
      }
      await runtime.serial(async () => {
        if (
          runtime.active &&
          !runtime.manualStop &&
          runtime.session === pending.session &&
          !headless.running
        ) {
          await replace();
        }
      });
    }
  }

  /** Forgets the failed checks and ends their alert. */
  async #conclude() {
    this.#uncertain = null;
    if (this.#alerted) {
      await endAlerts(
        this.runtime,
        'orchestrator.probe_indeterminate',
        'Session state is known again'
      );
      this.#alerted = false;
    }
  }

  /**
   * Under the per-id session lock, keep starts blocked across ticks until
   * the previous session can be accounted for.
   * @returns {Promise<TmuxProbe | {state:'headless'}>} The current session
   */
  async check() {
    const { runtime } = this;
    if (this.headless.termination.error) {
      return UNKNOWN;
    }
    const now = runtime.clock.now();
    const pending = this.#uncertain;
    if (pending && now < pending.retryAt) {
      return { state: 'unknown' };
    }
    const turn = this.headless.probe();
    if (turn === 'present') {
      await this.#conclude();
      return { state: 'headless' };
    }
    /** @type {TmuxProbe} */
    let result = { state: 'unknown' };
    if (turn === 'absent') {
      result = await this.tmux.probe().catch(() => UNKNOWN);
    }
    if (result.state !== 'unknown') {
      await this.#conclude();
      return result;
    }

    const failure = pending ?? {
      since: now,
      delay: 0,
      retryAt: now,
      alerted: false,
      error: `${turn === 'unknown' ? 'headless' : 'tmux'} probe indeterminate`,
    };
    this.#uncertain = failure;
    failure.delay = Math.min(60_000, failure.delay * 2 || TICK_MS);
    const deadline = failure.since + this.probeAlertMs;
    failure.retryAt = now + failure.delay;
    if (now < deadline) {
      failure.retryAt = Math.min(deadline, failure.retryAt);
    } else if (!failure.alerted) {
      await runtime.alert(
        'orchestrator.probe_indeterminate',
        'warn',
        failure.error
      );
      failure.alerted = true;
      this.#alerted = true;
    }
    return { state: 'unknown' };
  }
}
