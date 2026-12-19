import { TICK_MS } from './constants.mjs';

/** @import { Tmux, TmuxProbe } from './types.d.ts' */

/** @type {TmuxProbe} */
const UNKNOWN = { state: 'unknown' };

/** Tracks one orchestrator's unresolved liveness check across start attempts. */
export class SessionProbe {
  /** @type {{since:number, retryAt:number, delay:number, alerted:boolean, error:string} | null} */
  #uncertain = null;

  /**
   * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - The session owner
   * @param {import('./headless-driver.mjs').HeadlessDriver} headless - The local turn
   * @param {Tmux} tmux - The persistent session
   * @param {number} [probeAlertMs] - How long to wait before alerting
   */
  constructor(runtime, headless, tmux, probeAlertMs = 3 * 60_000) {
    this.runtime = runtime;
    this.headless = headless;
    this.tmux = tmux;
    this.probeAlertMs = probeAlertMs;
  }

  /** The diagnostic shown until a conclusive check. */
  get error() {
    return this.#uncertain?.error;
  }

  /**
   * Under the per-id session lock, keep starts blocked across ticks until
   * the previous session can be accounted for.
   * @returns {Promise<TmuxProbe | {state:'headless'}>} The current session
   */
  async check() {
    const { runtime } = this;
    const now = runtime.clock.now();
    const pending = this.#uncertain;
    if (pending && now < pending.retryAt) {
      return { state: 'unknown' };
    }
    const turn = this.headless.probe();
    if (turn === 'present') {
      this.#uncertain = null;
      return { state: 'headless' };
    }
    /** @type {TmuxProbe} */
    let result = { state: 'unknown' };
    if (turn === 'absent') {
      result = await this.tmux.probe().catch(() => UNKNOWN);
    }
    if (result.state !== 'unknown') {
      this.#uncertain = null;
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
    }
    return { state: 'unknown' };
  }
}
