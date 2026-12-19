import { canProbe, probeUsage } from '#providers/usage-probe.mjs';

import { reserveUsage } from './usage-limiter.mjs';
import { saveProbeWindows } from './usage-windows.mjs';

/** @import {Account,AccountsService,ServiceDeps,SettingsService,UsageWindowsService} from './types.d.ts' */
/** @import {ObservedWindow} from '#providers/types.d.ts' */
/** @typedef {{id:string,status:string,error?:string,windows?:ObservedWindow[]}} Outcome */
/** @typedef {{windows:ObservedWindow[],saved?:Promise<void>}} Reading */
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
   * @param {string} provider - Provider name
   * @param {Awaited<ReturnType<AccountsService['credential']>>} credential - Resolved login
   * @param {{interval:number,request:typeof fetch,signal:AbortSignal}} options - Refresh context
   * @returns {Promise<ProbeResult>} Shared result
   */
  probe = async (provider, credential, { interval, request, signal }) => {
    const { clock, concurrency } = this.deps;
    const reservation = await reserveUsage(
      this.deps,
      provider,
      credential.generation,
      { interval, concurrency }
    );
    if (!reservation.finish) {
      const { status, error, windows } = reservation;
      return { status, error, reading: windows && { windows } };
    }
    const result = await probeUsage(provider, credential, {
      request,
      signal,
      now: clock.now,
    });
    const observedAt = clock.now();
    const windows = result.windows?.map(window => ({ ...window, observedAt }));
    const merged = await reservation.finish(
      windows,
      result.error,
      result.retryMs
    );
    return {
      status: windows ? 'refreshed' : 'failed',
      error: result.error,
      reading: merged && { windows: merged },
    };
  };

  /**
   * Match the full credential before sharing a reading across labels.
   * @param {Account} current - Verified account
   * @param {string} generation - Credential fingerprint
   * @param {ObservedWindow[]} windows - Original observations
   */
  share = async (current, generation, windows) => {
    await saveProbeWindows(this.deps, current, windows);
    const { accounts } = this.deps;
    const peers = await accounts.list({
      provider: current.provider,
      enabled: true,
    });
    for (const peer of peers) {
      if (
        peer.id === current.id ||
        peer.secret.fingerprint !== current.secret.fingerprint ||
        !canProbe(peer)
      ) {
        continue;
      }
      const credential = await accounts.credential(peer.id, 'usage');
      if (credential.generation === generation) {
        await saveProbeWindows(this.deps, peer, windows);
      }
    }
  };

  /**
   * Share the HTTP result, then verify each label independently before saving.
   * @param {Account} account - Eligible account
   * @param {number} interval - Scheduled minutes
   * @param {typeof fetch} request - HTTP transport
   * @param {boolean} single - A fleet refresh already visits each label
   * @returns {Promise<Outcome>} Safe result
   */
  run = async (account, interval, request, single) => {
    const { accounts } = this.deps;
    const { id, provider } = account;
    const signal = this.controller.signal;
    try {
      const credential = await accounts.credential(id, 'usage');
      const key = `${provider}:${credential.generation}`;
      const task =
        this.pending.get(key) ??
        this.probe(provider, credential, { interval, request, signal });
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
        if (current.authKind === 'cli_login') {
          await saveProbeWindows(
            this.deps,
            current,
            reading?.windows ?? [],
            after.subscription
          );
        } else if (reading && !single) {
          await saveProbeWindows(this.deps, current, reading.windows);
        } else if (reading) {
          reading.saved ??= this.share(
            current,
            after.generation,
            reading.windows
          );
          await reading.saved;
        }
        this.history.set(id, {
          fingerprint: current.secret.fingerprint,
          error,
        });
        return { id, status, error, windows: reading?.windows };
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
        const result = await this.run(account, interval, request, Boolean(id));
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
