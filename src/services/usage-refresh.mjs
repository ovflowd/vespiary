import { MINUTE_MS } from '#core/constants.mjs';
import { canProbe, probeUsage } from '#providers/usage-probe.mjs';

import { USAGE_WINDOW_DEFAULT_MINUTES } from './constants.mjs';
import { peakPercent } from './usage-windows.mjs';

/** @import {Account,AccountsService,ServiceDeps,SettingsService,UsageWindowsService} from './types.d.ts' */
/** @typedef {{id:string,status:string,error?:string}} Outcome */

/**
 * One in-flight request and retry deadline per account, shared by scheduled
 * and interactive refreshes. Probe failures never become execution errors.
 * @param {ServiceDeps} deps - Store and clock
 * @param {{accounts:AccountsService,settings:SettingsService,usageWindows:UsageWindowsService}} services - Account services
 * @param {string} home - Daemon home
 */
export const createUsageRefresh = (deps, services, home) =>
  new UsageRefresh({ ...services, ...deps, home });
/** Shared refresh state for this daemon. */
class UsageRefresh {
  /**
   * @param {ServiceDeps & {accounts:AccountsService,settings:SettingsService,usageWindows:UsageWindowsService,home:string}} deps - Dependencies
   */
  constructor(deps) {
    this.deps = deps;
  }

  /** @type {Map<string,{at:number,next:number,failures:number,error?:string,fingerprint?:string}>} */
  history = new Map();
  /** @type {Map<string,Promise<Outcome>>} */
  pending = new Map();
  controller = new AbortController();

  /**
   * Read the last result for the current credential.
   * @param {Account} account - Account metadata
   */
  previous = account => {
    const entry = this.history.get(account.id);
    return entry?.fingerprint === account.secret.fingerprint
      ? entry
      : undefined;
  };
  /**
   * Public diagnostic for account and usage views.
   * @param {Account} account - Account metadata
   * @param {number} interval - Configured minutes
   */
  status = (account, interval) => ({
    supported: canProbe(account),
    interval,
    error: this.previous(account)?.error,
  });

  /**
   * Resolve the source of an orchestrator reading, including node logins.
   * @param {import("./types.d.ts").UsageWindowsRecord|null} record - Last observation
   */
  describe = async record => {
    if (!record) {
      return { usageWindows: [] };
    }
    const { accountId: id, windows: usageWindows } = record;
    const { settings, accounts } = this.deps;
    const { usageRefreshMin } = await settings.get('swarm');
    if (id) {
      try {
        const account = await accounts.get(id);
        return {
          usageWindows,
          usageProbe: this.status(account, usageRefreshMin),
        };
      } catch {
        // A removed account may still be named in the last state event.
      }
    }
    return {
      usageWindows,
      usageProbe: { supported: false, interval: usageRefreshMin },
    };
  };

  /** @type {Map<string,number>} */
  cooldowns = new Map();
  /**
   * Release only a cooldown this probe set, preserving independent limits
   * reported by a running job.
   * @param {Account} account - Account at the time of the response
   * @param {import('#providers/types.d.ts').ObservedWindow[]} windows - Merged measurements
   */
  applyCooldown = async (account, windows) => {
    const { clock, store } = this.deps;
    const { id, cooldownUntil } = account;
    const until = Math.max(
      0,
      ...windows
        .filter(w => (peakPercent([w], clock.now()) ?? 0) >= 100)
        .map(
          w =>
            w.resetsAt ??
            w.observedAt +
              (w.windowMinutes ?? USAGE_WINDOW_DEFAULT_MINUTES) * MINUTE_MS
        )
    );
    if (until === (cooldownUntil ?? 0)) {
      return;
    }
    if (
      until < (cooldownUntil ?? 0) &&
      this.cooldowns.get(id) !== cooldownUntil
    ) {
      return;
    }
    await store.run(
      'UPDATE accounts SET cooldown_until = ? WHERE id = ? AND COALESCE(cooldown_until, 0) = ?',
      [until || null, id, cooldownUntil ?? 0]
    );
    if (until) {
      this.cooldowns.set(id, until);
    } else {
      this.cooldowns.delete(id);
    }
  };

  /**
   * Check again after I/O in case the account changed mid-request.
   * @param {Account} account - Eligible account
   * @param {typeof fetch} request - HTTP transport
   * @returns {Promise<Outcome>} Safe result
   */
  run = async (account, request) => {
    const { accounts, clock, usageWindows, home } = this.deps;
    const { id, provider } = account;
    const signal = this.controller.signal;
    const fingerprint = account.secret.fingerprint;
    const at = clock.now();
    try {
      const secret = await accounts.credential(id);
      const result = await probeUsage(home, account, secret, {
        request,
        signal,
      });
      const current = await accounts.get(id);
      if (
        signal.aborted ||
        !current.enabled ||
        current.secret.fingerprint !== fingerprint
      ) {
        return { id, status: 'skipped' };
      }
      if (result.windows) {
        const saved = await usageWindows.record(
          {
            provider,
            accountId: id,
            windows: result.windows.map(window => ({
              ...window,
              observedAt: at,
            })),
          },
          true
        );
        await this.applyCooldown(current, saved.windows);
        this.history.set(id, {
          at,
          next: at + 30000,
          failures: 0,
          fingerprint,
        });
        return { id, status: 'refreshed' };
      }
      return this.failed(account, result.error, result.retryMs);
    } catch {
      return this.failed(account, 'Could not read login or save usage');
    }
  };
  /**
   * Honor Retry-After even when longer than local exponential backoff.
   * @param {Account} account - Failed account
   * @param {string} error - Safe reason
   * @param {number} [retry] - Server delay
   * @returns {Outcome} Diagnostic
   */
  failed = (account, error, retry = 0) => {
    const { clock } = this.deps;
    const failures = (this.previous(account)?.failures ?? 0) + 1;
    const at = clock.now();
    const next = at + Math.max(retry, Math.min(60, 2 ** failures) * MINUTE_MS);
    this.history.set(account.id, {
      at,
      next,
      failures,
      error,
      fingerprint: account.secret.fingerprint,
    });
    return { id: account.id, status: 'failed', error };
  };
  /**
   * Scheduled checks skip recently probed accounts. All callers share backoff.
   * @param {string} [id] - One account or all
   * @param {number} [interval] - Minutes for scheduled checks
   * @param {typeof fetch} [request] - HTTP transport
   */
  refresh = async (id, interval = 0, request = fetch) => {
    const { accounts, clock } = this.deps;
    let list;
    if (id) {
      const selected = await accounts.get(id);
      list = [selected];
    } else {
      list = await accounts.list();
    }
    const signal = this.controller.signal;
    /** @type {Outcome[]} */
    const results = [];
    for (const account of list) {
      if (signal.aborted) {
        break;
      }
      const prior = this.previous(account);
      const now = clock.now();
      if (!account.enabled || !canProbe(account)) {
        results.push({
          id: account.id,
          status: account.enabled ? 'unsupported' : 'disabled',
        });
      } else if (
        prior &&
        (now < prior.next || now < prior.at + interval * MINUTE_MS)
      ) {
        results.push({
          id: account.id,
          status: prior.error ? 'backoff' : 'recent',
          error: prior.error,
        });
      } else {
        const work = this.pending.get(account.id) ?? this.run(account, request);
        this.pending.set(account.id, work);
        const result = await work;
        this.pending.delete(account.id);
        results.push(result);
      }
    }
    return { results };
  };
  /**
   * Re-read settings so changes take effect without restarting.
   * @param {typeof fetch} [request] - HTTP transport
   */
  tick = async request => {
    const { usageRefreshMin } = await this.deps.settings.get('swarm');
    if (usageRefreshMin) {
      await this.refresh(undefined, usageRefreshMin, request);
    }
  };
  /** Cancel outstanding requests on shutdown. */
  stop = () => {
    this.controller.abort();
    this.controller = new AbortController();
  };
}
