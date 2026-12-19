import { cooldownUntil } from '#providers/limits.mjs';
import {
  newestWindows,
  readWrittenWindows,
} from '#providers/usage-windows.mjs';

import { loginStamp } from './login-stamp.mjs';
import { previewClaims } from './preview-claims.mjs';
import { SessionState } from './session-state.mjs';

/** @import { ObservedWindow, ProviderAdapter, SetupScreen, UsageEntry, UsageLimit } from '#providers/types.d.ts' */
/** @import { PendingWork, Session, UsageToday } from './types.d.ts' */

/** Track the running session's usage, login and pending work. */
export class OrchestratorRuntime extends SessionState {
  #guardSaved = '';

  /**
   * A new login of the session's own account seen on its sign-in screen, kept
   * until a later pass confirms the screen outlived it.
   *
   * @type {{ startedAt: number, stamp: number } | null}
   */
  #newLogin = null;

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

    this.#guardSaved = json;
    await this.kvSet('guard', this.guard);
  }

  /**
   * The work waiting for the orchestrator: unanswered requests, unacknowledged
   * jobs and the approvals it asked for that were decided but not yet delivered.
   *
   * @param {boolean} [preview] - Only inspect existing claims
   * @returns {Promise<PendingWork>} The waiting work
   */
  async gatherPending(preview = false) {
    const requests = await this.services.requests.unanswered(0);
    const jobs = await this.services.jobs.unacked({ limit: 50 });
    const creators = new Map(jobs.map(job => [job.id, job.createdBy]));
    const all = {
      requests: requests.map(request => ({
        id: request.id,
        revision: request.revision,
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

    if (preview && this.coordinator.ids().length > 1) {
      return previewClaims(this, all);
    }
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
