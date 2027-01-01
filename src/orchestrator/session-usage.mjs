import { cooldownUntil } from '#providers/limits.mjs';
import {
  newestWindows,
  readWrittenWindows,
} from '#providers/usage-windows.mjs';

import { SessionEvents } from './session-events.mjs';

/** @import { AccountFailure } from '#services/types.d.ts' */
/** @import { ObservedWindow, ProviderAdapter, UsageLimit } from '#providers/types.d.ts' */
/** @import { UsageToday } from './types.d.ts' */

export const SessionUsage = class SessionUsage extends SessionEvents {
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
   * Blames the account a turn failed on: cooled down until the reset on a
   * usage limit, else its last error.
   *
   * @param {{ id: string, held?: string | null }} account - The account, and
   * the credential the turn had, by fingerprint
   * @param {string} error - The error
   * @param {UsageLimit | null} limit - The usage limit it is, if any
   * @param {AccountFailure} [failure] - What kind
   * of error it is, unless its text tells
   * @returns {Promise<void>}
   */
  async blameAccount({ id, held }, error, limit, failure) {
    const { accounts } = this.services;
    if (limit) {
      await accounts.setCooldown(id, {
        until: cooldownUntil(limit, this.clock.now()),
        error,
        held,
      });
    } else {
      await accounts.setError(id, error, { failure, held });
    }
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
};
