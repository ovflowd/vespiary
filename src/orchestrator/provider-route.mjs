/** What an orchestrator's route means: its target, its limits and its news. */

import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';
import { inRotation } from '#services/account-selection.mjs';
import { fallbacksOf } from '#web/lib/orchestrator-fallbacks.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { Alternate, ProviderRoute } from './failover-types.d.ts' */

/** @typedef {Settings['orchestrator']} Policy */
/** @typedef {Policy['provider']} Provider */

/** The least time on another provider, and before a failing one is retried. */
export const DWELL_MS = 5 * MINUTE_MS;

const MAX_HOLD_MS = 6 * HOUR_MS;

/** @returns {ProviderRoute} The configured provider, with nothing held */
export const directRoute = () => ({ alternate: null, since: 0, holds: {} });

/**
 * @param {Policy} settings - Configured orchestrator
 * @returns {Set<Provider>} The providers it may run on, its own first
 */
export const providerChain = settings =>
  new Set([
    settings.provider,
    .../** @type {Provider[]} */ (fallbacksOf(settings)),
  ]);

/**
 * @param {Policy} settings - Configured orchestrator
 * @param {Alternate | null} alternate - Fallback, if it runs on one
 * @returns {Policy} The settings it runs with
 */
export const alternateSettings = (settings, alternate) =>
  alternate
    ? {
        ...settings,
        ...alternate,
        accountFailover: false,
        model: null,
        effort: undefined,
      }
    : settings;

/**
 * Keep the running target through turns and guard restarts, and the fallback
 * through a daemon restart.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {Policy} settings - Configured orchestrator
 * @returns {Policy} What runs, or starts next
 */
export const activeTarget = ({ session, route }, settings) => {
  if (!session) {
    return alternateSettings(settings, route.alternate);
  }
  const { provider, model, effort, mode, account, accountFailover } = session;
  return {
    ...settings,
    account: account ?? null,
    accountFailover:
      provider === settings.provider && account === settings.account
        ? settings.accountFailover
        : accountFailover,
    provider,
    model,
    effort,
    mode,
  };
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @returns {Promise<Settings>}
 * Settings with the current orchestrator's effective configuration.
 */
export const settingsOf = async runtime => {
  const all = await runtime.services.settings.getAll();
  const orchestrator = await runtime.orchestratorSettings();
  return { ...all, orchestrator };
};

/**
 * A provider that fails again within an hour of its start is tried less and
 * less often, so that two of them do not swap a conversation all night.
 * @param {ProviderRoute} route - Current route
 * @param {Provider} provider - Failing provider
 * @param {{ now: number, reset: number }} hold - When the limit of its CLI's own
 * login resets, if it hit one
 */
export const hold = (route, provider, { now, reset }) => {
  const last = route.holds[provider];
  const ran = (route.downSince ?? now) - route.since;
  const again =
    last && ran < HOUR_MS && now - Math.max(last.until, last.reset) < DAY_MS;
  const count = again ? last.count : 0;
  const wait = Math.min(DWELL_MS * 2 ** count, MAX_HOLD_MS);
  route.holds[provider] = { until: now + wait, reset, count: count + 1 };
};

/**
 * A short error passes by itself, and often comes from another run on the same
 * account, so it says little about a conversation that works.
 * @param {string | undefined} reason - Why an account cannot start a run
 * @returns {boolean} Whether the reason warrants pausing for account cooldown.
 */
export const coolsDown = reason => Boolean(reason?.endsWith('cooling down'));

/**
 * Whether a lasting process still runs on a credential that was replaced. One
 * from before Vespiary kept track counts as current.
 * @param {OrchestratorRuntime['session']} session - Running session
 * @param {Account | undefined} account - Its account now
 * @returns {boolean}
 * Whether the session fingerprint differs from the credential in the store.
 */
export const staleCredential = (session, account) =>
  session?.credential !== undefined &&
  session.credential !== (account?.secret.fingerprint ?? null);

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @returns {Promise<string | null>} Why the fallback may not be used any more,
 * null when it may or none is in use
 */
export const fallbackRefusal = async runtime => {
  const { alternate } = runtime.route;
  if (!alternate) {
    return null;
  }
  const { provider, account: pinned } = alternate;
  const { providers, orchestrator } = await settingsOf(runtime);
  if (!providers[provider].enabled) {
    return 'the provider is disabled';
  }
  if (!providerChain(orchestrator).has(provider)) {
    return 'it is no longer a fallback';
  }
  const { accounts } = runtime.services;
  const { account, reason } = await accounts.resolve(provider, { pinned });
  // Vespiary picked it, so no one pinned it.
  if (account && !inRotation(account)) {
    return `account ${account.label} is kept for pinned runs`;
  }
  return reason && !coolsDown(reason) ? reason : null;
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @returns {Promise<boolean>} Whether the running session holds a credential
 * that was replaced since
 */
export const holdsOldCredential = async ({ session, services }) => {
  if (!session?.accountId || session.credential === undefined) {
    return false;
  }
  const { provider, accountId } = session;
  const accounts = await services.accounts.list({ provider });
  return staleCredential(
    session,
    accounts.find(({ id }) => id === accountId)
  );
};

/**
 * Whether the running session may still get work. Wakes arrive between guard
 * passes, so also right after a fallback lost its access, or anyone replaced
 * the credential the process holds.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @returns {Promise<boolean>} True when it may
 */
export const mayWork = async runtime => {
  const refusal = await fallbackRefusal(runtime);
  if (refusal) {
    return false;
  }
  const old = await holdsOldCredential(runtime);
  return !old;
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {ProviderRoute} last - Where it ran
 * @param {ProviderRoute} next - Where it runs now
 * @returns {Promise<string>} What people are told
 */
const newsOf = async (runtime, last, { alternate, stranded, reason }) => {
  const { provider: own } = await runtime.orchestratorSettings();
  const from = last.alternate?.provider ?? own;
  const [old, now] = [from, alternate?.provider ?? own].map(
    id => runtime.getProvider(id).label
  );
  if (stranded) {
    return `The orchestrator stopped on ${old}: ${reason}, and no other provider can run. It starts again once one can.`;
  }
  if (!alternate) {
    return `The orchestrator is back on ${now}.`;
  }
  const { gate } = await runtime.services.settings.get('security');
  const ungated =
    from === 'claude' && gate.enabled
      ? ' It works without the confirmation gate there.'
      : '';
  return `The orchestrator moved from ${old} to ${now}: ${reason}.${ungated}`;
};

/**
 * Record where it runs next, and tell everyone when that changed. Only call it
 * while nothing runs, or to note that its own provider started again.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {ProviderRoute} next - The new route
 */
export const takeRoute = async (runtime, next) => {
  const last = runtime.route;
  await runtime.setRoute(next);
  const moved = last.alternate?.provider !== next.alternate?.provider;
  if (!moved && Boolean(last.stranded) === Boolean(next.stranded)) {
    return;
  }
  if (moved && !next.stranded) {
    // The news of the move also tells that a pause is over.
    runtime.guard.usageLimit = null;
  }
  const text = await newsOf(runtime, last, next);
  const back = !next.alternate && !next.stranded;
  // Everyone heard that it paused, so everyone hears that it goes on.
  await runtime.alert('orchestrator.moved', back ? 'info' : 'warn', text, {
    broadcast: true,
    severity: back ? 'success' : 'warning',
  });
};
