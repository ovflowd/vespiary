import { FAILED_STARTS_ALERT, START_BACKOFF_MS } from './constants.mjs';

/** @import { OrchestratorRuntime } from './runtime.mjs' */

/**
 * Closes one orchestrator's alerts of one kind, as their problem is over.
 *
 * @param {OrchestratorRuntime} runtime - The orchestrator
 * @param {string} kind - The alerts' kind
 * @param {string} reason - Why they are over
 * @returns {Promise<void>}
 */
export const endAlerts = async ({ services, id }, kind, reason) => {
  await services.eventsLog.endAlerts({ kind, orchestratorId: id }, reason);
};

/**
 * Counts the starts that failed in a row, spaces the next ones and tells the
 * humans while the orchestrator keeps failing.
 */
export class StartBackoff {
  #failures = 0;

  #nextAt = 0;

  /** An alert may be open, also one an earlier daemon raised. */
  #alerted = true;

  /** @param {OrchestratorRuntime} runtime - The orchestrator */
  constructor(runtime) {
    this.runtime = runtime;
  }

  /**
   * Whether the next start still has to wait.
   *
   * @returns {boolean} True during the back-off
   */
  get waiting() {
    return this.runtime.clock.now() < this.#nextAt;
  }

  /**
   * Whether it failed to start again after a first retry.
   *
   * @returns {boolean} Whether at least two consecutive launches failed.
   */
  get keepsFailing() {
    return this.#failures > 1;
  }

  /**
   * Counts a failed start, backs off before the next one, and marks the
   * orchestrator failed, alerting the humans while it keeps failing and no
   * alert asks for action.
   *
   * @param {string} alertText - The alert, should this failure reach the
   * threshold
   * @returns {Promise<void>}
   */
  async failed(alertText) {
    const { runtime } = this;
    this.#failures += 1;
    const step = Math.min(this.#failures, START_BACKOFF_MS.length - 1);
    this.#nextAt = runtime.clock.now() + (START_BACKOFF_MS[step] ?? 0);
    await runtime.setState('failed', { error: runtime.lastError });

    if (this.#failures < FAILED_STARTS_ALERT) {
      return;
    }
    const kind = 'orchestrator.failed';
    const asking = await runtime.services.eventsLog.hasFreshAlert({
      kind,
      orchestratorId: runtime.id,
    });
    if (!asking) {
      this.#alerted = true;
      await runtime.alert(kind, 'error', alertText);
    }
  }

  /**
   * Forgets the failed starts and ends their alert, so the next start runs at
   * once and the next alert takes as many failures again.
   *
   * @param {string} reason - Why they are over
   * @returns {Promise<void>}
   */
  async reset(reason) {
    this.#nextAt = 0;
    this.#failures = 0;
    if (this.#alerted) {
      await endAlerts(this.runtime, 'orchestrator.failed', reason);
      this.#alerted = false;
    }
  }
}
