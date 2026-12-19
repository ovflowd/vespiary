import { MINUTE_MS } from '#core/constants.mjs';
import { canProbe, probeUsage } from '#providers/usage-probe.mjs';

import { USAGE_WINDOW_DEFAULT_MINUTES } from './constants.mjs';
import { reserveUsage } from './usage-limiter.mjs';
import { peakPercent } from './usage-windows.mjs';

/** @import {Account,AccountsService,ServiceDeps,SettingsService,UsageWindowsService} from './types.d.ts' */
/** @typedef {{id:string,status:string,error?:string}} Outcome */
/** @typedef {{attemptedAt:number,windows:import('#providers/types.d.ts').ObservedWindow[],ids:Set<string>}} Reading */
/** @typedef {{status:string,error?:string,reading?:Reading}} ProbeResult */

/**
 * One in-flight request and retry deadline per credential, shared by scheduled
 * and interactive refreshes. Probe failures never become execution errors.
 * @param {ServiceDeps} deps - Store and clock
 * @param {{accounts:AccountsService,settings:SettingsService,usageWindows:UsageWindowsService}} services - Account services
 * @param {number} [concurrency] - Maximum calls per provider
 */
export const createUsageRefresh = (deps, services, concurrency = 2) =>
  new UsageRefresh({ ...services, ...deps, concurrency });
/** Shared refresh state for this daemon. */
class UsageRefresh {
  /**
   * @param {ServiceDeps & {accounts:AccountsService,settings:SettingsService,usageWindows:UsageWindowsService,concurrency:number}} deps - Dependencies
   */
  constructor(deps) {
    this.deps = deps;
  }

  /** @type {Map<string,{fingerprint?:string,error?:string}>} */
  history = new Map();
  /** @type {Map<string,Promise<ProbeResult>>} */
  pending = new Map();
  /** @type {Map<string,Reading>} */
  cache = new Map();
  controller = new AbortController();

  /**
   * Public diagnostic for account and usage views.
   * @param {Account} account - Account metadata
   * @param {number} interval - Configured minutes
   */
  status = (account, interval) => ({
    supported: canProbe(account),
    interval,
    error:
      this.history.get(account.id)?.fingerprint === account.secret.fingerprint
        ? this.history.get(account.id)?.error
        : undefined,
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

  /**
   * @param {Account} account - Verified account
   * @param {import('#providers/types.d.ts').ObservedWindow[]} measured - Provider observations
   */
  save = async ({ provider, id }, measured) => {
    const { clock, accounts, usageWindows } = this.deps;
    const { windows } = await usageWindows.record(
      { provider, accountId: id, windows: measured },
      true
    );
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
    await accounts.setCooldown(id, { source: 'probe', until: until || null });
  };

  /**
   * @param {string} provider - Provider name
   * @param {Awaited<ReturnType<AccountsService['credential']>>} credential - Resolved login
   * @param {{key:string,interval:number,request:typeof fetch,signal:AbortSignal}} options - Refresh context
   * @returns {Promise<ProbeResult>} Shared result
   */
  probe = async (provider, credential, { key, interval, request, signal }) => {
    const { clock, concurrency } = this.deps;
    const reservation = await reserveUsage(
      this.deps,
      provider,
      credential.generation,
      { interval, concurrency }
    );
    if (!reservation.finish) {
      const cached = this.cache.get(key);
      const reading =
        reservation.status === 'recent' &&
        cached?.attemptedAt === reservation.attemptedAt
          ? cached
          : undefined;
      return { status: reservation.status, error: reservation.error, reading };
    }
    const result = await probeUsage(provider, credential, {
      request,
      signal,
      now: clock.now,
    });
    await reservation.finish(result.error, result.retryMs);
    if (!result.windows) {
      return { status: 'failed', error: result.error };
    }
    const observedAt = clock.now();
    const windows = result.windows.map(window => ({ ...window, observedAt }));
    return {
      status: 'refreshed',
      reading: {
        attemptedAt: reservation.attemptedAt,
        windows,
        ids: new Set(),
      },
    };
  };

  /**
   * Share the HTTP result, then verify each label independently before saving.
   * @param {Account} account - Eligible account
   * @param {number} interval - Scheduled minutes
   * @param {typeof fetch} request - HTTP transport
   * @returns {Promise<Outcome>} Safe result
   */
  run = async (account, interval, request) => {
    const { accounts } = this.deps;
    const { id, provider } = account;
    const signal = this.controller.signal;
    try {
      const credential = await accounts.credential(id, 'usage');
      const key = `${provider}:${credential.generation}`;
      const task =
        this.pending.get(key) ??
        this.probe(provider, credential, { key, interval, request, signal });
      this.pending.set(key, task);
      try {
        const { status, error, reading } = await task;
        const current = await accounts.get(id);
        const after = await accounts.credential(id, 'usage');
        if (
          signal.aborted ||
          !current.enabled ||
          after.generation !== credential.generation
        ) {
          return { id, status: 'skipped' };
        }
        if (reading && !reading.ids.has(id)) {
          reading.ids.add(id);
          await this.save(current, reading.windows);
          if (account.authKind !== 'cli_login') {
            this.cache.set(key, reading);
          }
        }
        this.history.set(id, {
          fingerprint: current.secret.fingerprint,
          error,
        });
        return { id, status, error };
      } finally {
        if (this.pending.get(key) === task) {
          this.pending.delete(key);
        }
      }
    } catch {
      const error = 'Could not read login or save usage';
      this.history.set(id, { fingerprint: account.secret.fingerprint, error });
      return { id, status: 'failed', error };
    }
  };
  /**
   * Scheduled checks skip recently probed accounts. All callers share backoff.
   * @param {string} [id] - One account or all
   * @param {number} [interval] - Minutes for scheduled checks
   * @param {typeof fetch} [request] - HTTP transport
   */
  refresh = async (id, interval = 0, request = fetch) => {
    const { accounts } = this.deps;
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

      if (!account.enabled || !canProbe(account)) {
        results.push({
          id: account.id,
          status: account.enabled ? 'unsupported' : 'disabled',
        });
      } else {
        const result = await this.run(account, interval, request);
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
