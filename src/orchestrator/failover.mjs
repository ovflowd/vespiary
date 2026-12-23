import { DAY_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';

import {
  leavesLogin,
  loginOutage,
  resolveLogin,
  runsOnLogin,
} from './cli-login.mjs';
import { DISABLED, PROVIDER_MOVED } from './constants.mjs';
import { renewedGuardState } from './guard.mjs';
import {
  alternateSettings,
  coolsDown,
  directRoute,
  DWELL_MS,
  fallbackRefusal,
  hold,
  holdsOldCredential,
  providerChain,
  settingsOf,
  takeRoute,
} from './provider-route.mjs';
import { endSession, reportBlocker } from './replacement.mjs';
import { providerReady } from './setup.mjs';
import { endPause } from './usage-pause.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { Orchestrator } from './controller.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { Alternate, Outage, ProviderRoute } from './failover-types.d.ts' */
/** @import { Policy, Provider } from './provider-route.mjs' */
/** @import { TmuxProbe } from './types.d.ts' */

/** @typedef {TmuxProbe | {state: 'headless'}} Presence */

/** The dashboard shows a link to the review next to these words. */
const UNREVIEWED = 'terms review needed in the dashboard';

/** How long an orchestrator is left alone after it last did something. */
const QUIET_MS = 30_000;

/**
 * Check an account before the first work goes to it unasked. A failed check
 * rules the account out for a while, so it is not repeated on every pass.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {Account} account - Usable login
 * @returns {Promise<Account | null>} The account, null when it failed
 */
const verified = async ({ services, clock, log }, account) => {
  const { id, lastVerifiedAt } = account;
  if (lastVerifiedAt !== null && clock.now() - lastVerifiedAt < DAY_MS) {
    return account;
  }
  try {
    const { ok } = await services.accounts.test(id);
    if (!ok) {
      return null;
    }
    const checked = await services.accounts.get(id);
    return checked;
  } catch (error) {
    log.warn({ err: error, accountId: id }, 'could not test a fallback');
    return null;
  }
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {Provider} provider - Fallback
 * @returns {Promise<Account | null>} Its best account that passes the check
 */
const fallbackAccount = async (runtime, provider) => {
  const { accounts } = runtime.services;
  const ranked = await accounts.candidates(provider);
  for (const { id } of ranked) {
    const { account } = await accounts.resolve(provider, { pinned: id });
    const reviewed = await accounts.ready(provider, id, false);
    if (!account || !reviewed) {
      continue;
    }
    const checked = await verified(runtime, account);
    if (checked) {
      return checked;
    }
  }
  return null;
};

/**
 * The configured provider keeps its own account policy and CLI login.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {Settings} all - Settings of this orchestrator
 * @returns {Promise<{ account?: Account, reason?: string }>} Its account, none
 * for the CLI's login, or why it cannot start
 */
const configuredLogin = async (runtime, { orchestrator, providers }) => {
  const { provider } = orchestrator;
  if (!providers[provider].enabled) {
    return { reason: 'the provider is disabled' };
  }
  const { account, reason } = await resolveLogin(runtime, orchestrator);
  if (reason) {
    return { reason };
  }
  const { accounts } = runtime.services;
  const reviewed = await accounts.ready(provider, account?.id ?? null, false);
  return reviewed ? { account } : { reason: UNREVIEWED };
};

/**
 * How a fallback may run. Without a prompt it can read, Vespiary could neither
 * wake a terminal nor tell whether it holds a draft, so the orchestrator could
 * never move back. Some logins work only for headless turns.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {Policy} settings - Configured orchestrator
 * @param {Provider} provider - Fallback
 * @returns {Policy['mode'][]} The modes to try, in order
 */
const modesOf = (runtime, { mode }, provider) =>
  mode === 'tmux' && runtime.getProvider(provider).paneHints.composer
    ? ['tmux', 'headless']
    : ['headless'];

/**
 * @param {Orchestrator} controller - Session owner
 * @param {Settings} all - Settings of this orchestrator
 * @param {Provider} provider - Candidate
 * @returns {Promise<{ alternate: Alternate | null } | null>} Where it runs, or
 * null when it cannot start
 */
const candidate = async ({ runtime, setup }, all, provider) => {
  const { orchestrator: settings, providers } = all;
  const held = runtime.route.holds[provider]?.until ?? 0;
  if (!providers[provider].enabled || held > runtime.clock.now()) {
    return null;
  }
  if (provider === settings.provider) {
    const { account: own, reason } = await configuredLogin(runtime, all);
    if (reason) {
      return null;
    }
    // Only a working fallback is worth keeping over a start that fails.
    if (runtime.route.alternate) {
      const runs = await setup.canLaunch(all, own);
      return runs ? { alternate: null } : null;
    }
    return { alternate: null };
  }
  const account = await fallbackAccount(runtime, provider);
  if (!account) {
    return null;
  }
  for (const mode of modesOf(runtime, settings, provider)) {
    const alternate = {
      provider,
      mode,
      account: account.id,
    };
    const orchestrator = alternateSettings(settings, alternate);
    const runs = await setup.canLaunch({ ...all, orchestrator }, account);
    if (runs) {
      return { alternate };
    }
  }
  return null;
};

/**
 * The configured provider comes first, then another account of the fallback
 * that runs now, then the others in their order.
 * @param {Orchestrator} controller - Session owner
 * @param {Settings} all - Settings of this orchestrator
 * @param {Provider | null} failing - Left out, as no account records its
 * failure
 */
const firstCandidate = async (controller, all, failing) => {
  const now = controller.runtime.route.alternate?.provider;
  const [own, ...others] = providerChain(all.orchestrator);
  const chain = [
    own,
    ...others.filter(id => id === now),
    ...others.filter(id => id !== now),
  ].filter(id => id !== failing);
  for (const provider of chain) {
    const found = await candidate(controller, all, provider);
    if (found) {
      return found;
    }
  }
  return null;
};

/**
 * What the logins say about the running provider.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {Settings} all - Settings of this orchestrator
 * @returns {Promise<string | Outage | null | undefined>} Why it cannot go on,
 * null when the account policy handles it, undefined when its login is fine
 */
const accessOutage = async (runtime, all) => {
  const { services, session, route } = runtime;
  if (route.alternate) {
    const refusal = await fallbackRefusal(runtime);
    const old = await holdsOldCredential(runtime);
    return refusal ?? (old ? 'its credential was replaced' : undefined);
  }
  const active = await runtime.activeSettings();
  const { provider } = active;
  if (!all.providers[provider].enabled) {
    return 'the provider is disabled';
  }
  if (!session?.accountId) {
    return loginAccess(runtime, active);
  }
  const { account, reason } = await resolveLogin(runtime, active);
  if (!reason) {
    return account?.id === session.accountId ? undefined : null;
  }
  // None of them is free, and another one may be worse off than its own.
  const own = await services.accounts.resolve(provider, {
    pinned: session.accountId,
  });
  // Its own can be fine and still be kept for pinned runs.
  const why = own.reason ?? reason;
  return coolsDown(why) ? undefined : why;
};

/**
 * The same without an account: the CLI's own login runs, or the next start
 * uses an account if there is any.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {Policy} active - What runs, or starts next
 * @returns {ReturnType<typeof accessOutage>} As above
 */
async function loginAccess(runtime, active) {
  const outage = loginOutage(runtime, active.provider);
  if (runtime.session && outage) {
    const leaves = await leavesLogin(runtime, active);
    return leaves ? null : outage;
  }
  if (runsOnLogin(runtime.session, active.provider)) {
    return undefined;
  }
  const { account, reason } = await resolveLogin(runtime, active);
  if (reason) {
    return coolsDown(reason) ? undefined : reason;
  }
  return account ? undefined : (outage ?? undefined);
}

/**
 * Why the running provider cannot do the work, if it cannot.
 * @param {Orchestrator} controller - Session owner
 * @param {Settings} all - Settings of this orchestrator
 * @param {number} now - Current time
 * @returns {Promise<Outage | null>} The outage
 */
const outageOf = async ({ runtime, tmuxDriver, headless }, all, now) => {
  const found = await accessOutage(runtime, all);
  if (typeof found === 'string') {
    // A session ran into the limit. Otherwise its account alone says when.
    const failed = runtime.session && found.endsWith('usage limited');
    return { reason: found, ...(failed && { until: now }) };
  }
  if (found !== undefined) {
    return found;
  }
  return tmuxDriver.starts.keepsFailing || headless.keepsFailing
    ? { reason: 'it keeps failing', until: now, failing: true }
    : null;
};

/**
 * Whether a working fallback can give its place back without losing anything.
 * Open requests do not hold it: the next session gets them at its start.
 * @param {OrchestratorRuntime} runtime - Session owner
 */
const settled = ({ guard, route, lastObservation, session, clock }) => {
  if (!session) {
    return true;
  }
  const now = clock.now();
  const active = Math.max(guard.lastActivityAt, guard.lastNudgeAt);
  return (
    now - route.since >= DWELL_MS &&
    now - active >= QUIET_MS &&
    !lastObservation.busy &&
    !lastObservation.dialog
  );
};

/**
 * End what runs now, once nothing would be lost.
 * @param {Orchestrator} controller - Session owner
 * @param {Presence} current - What runs now
 * @param {OrchestratorRuntime['draftWait']} draftWait - The wait so far
 * @returns {Promise<boolean | null>} Null once nothing runs, else whether the
 * guard goes on with the old session
 */
const endCurrent = async (controller, current, draftWait) => {
  const { runtime, headless, probe } = controller;
  const leading = await runtime.stillLeader('changing its provider');
  if (!leading || headless.running) {
    return false;
  }
  if (current.state === 'absent') {
    return null;
  }
  const blocker = await endSession(controller, runtime.session, current);
  if (blocker) {
    await reportBlocker(runtime, blocker, draftWait);
    return true;
  }
  const left = await probe.check();
  return left.state === 'absent' ? null : false;
};

/**
 * With nowhere to go it waits for the first limit to reset, and whoever writes
 * meanwhile hears so, as in any pause.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {Settings} all - Settings of this orchestrator
 * @param {string} [text] - Why the last fallback ended
 * @returns {Promise<OrchestratorRuntime['guard']['usageLimit']>} The pause, null
 * when it waits for something else
 */
const strandedPause = async (runtime, all, text = '') => {
  const last = await runtime.activeSettings();
  const resets = [];
  for (const settings of [all.orchestrator, last]) {
    const { reason, until } = await resolveLogin(runtime, settings);
    if (reason?.endsWith('usage limited') && until) {
      resets.push(until);
    }
  }
  return resets.length
    ? {
        text,
        resetsAt: Math.min(...resets),
        since: runtime.clock.now(),
        login: { provider: last.provider, accountId: last.account },
        retriedFor: null,
        busyTicks: 0,
      }
    : null;
};

/**
 * End the session, then start on the other provider. The route changes only
 * while nothing runs, so it always names the provider of a pane found later.
 * @param {Orchestrator} controller - Session owner
 * @param {Settings} all - Settings of this orchestrator
 * @param {{ current: Presence, from: Provider, to: Alternate | null, outage: Outage | null, draftWait: OrchestratorRuntime['draftWait'] }} change
 * - What runs now, and where it moves and why
 * @returns {Promise<boolean>} Whether the guard goes on with the old session
 */
const move = async (controller, all, change) => {
  const { runtime, tmuxDriver } = controller;
  const { current, from, to, outage, draftWait } = change;
  const kept = await endCurrent(controller, current, draftWait);
  if (kept !== null) {
    return kept;
  }
  const now = runtime.clock.now();
  const { route } = runtime;
  // Shows what it waits for when it cannot run on its own provider either.
  const target = alternateSettings(all.orchestrator, to);
  if (target.provider !== from && outage?.until !== undefined) {
    hold(route, from, { now, reset: outage.until });
  }
  runtime.lastError = null;
  const ready = await providerReady(runtime, target);
  if (target.provider === from && ready) {
    // Another account of a limited provider can take over at once.
    await endPause(runtime);
  }
  const reason = to?.provider === from ? route.reason : outage?.reason;
  const stranded = !to && !ready;
  runtime.guard = renewedGuardState(runtime.guard, now);
  if (stranded) {
    runtime.guard.usageLimit = await strandedPause(runtime, all, reason);
  }
  await runtime.saveGuard();
  await runtime.publishUsageLimit();
  await tmuxDriver.starts.reset('Moved to another provider or account');
  controller.setup.redetectNext();
  await takeRoute(runtime, {
    alternate: to,
    since: now,
    holds: route.holds,
    reason,
    stranded,
  });
  if (ready) {
    await runtime.logRestart(PROVIDER_MOVED, 'failover');
    await controller.launch(PROVIDER_MOVED);
  }
  return false;
};

/**
 * Where to go now, if anywhere.
 * @param {Orchestrator} controller - Session owner
 * @param {Settings} all - Settings of this orchestrator
 * @param {{ from: Provider, outage: Outage | null }} state - What runs
 * @returns {Promise<{ alternate: Alternate | null } | null>} The next target,
 * null to stay
 */
const nextTarget = async (controller, all, { from, outage }) => {
  const { runtime } = controller;
  const { alternate } = runtime.route;
  if (!outage) {
    return alternate && settled(runtime)
      ? candidate(controller, all, all.orchestrator.provider)
      : null;
  }
  const { failing } = outage;
  const found = await firstCandidate(controller, all, failing ? from : null);
  // With nothing to take over, one that fails is tried again where it is. A
  // fallback that may not run ends, so the status shows what is waited for.
  return found ?? (alternate && !failing ? { alternate: null } : null);
};

/**
 * Move to a fallback during an outage, and back once the configured provider
 * works again and the fallback is idle.
 * @param {Orchestrator} controller - Session owner
 * @param {Presence} current - What runs now
 * @param {OrchestratorRuntime['draftWait']} draftWait - How long a draft has
 * held a move
 * @returns {Promise<boolean | null>} Null to go on as without fallbacks, else
 * whether the guard may watch the session it kept
 */
export const routeProvider = async (controller, current, draftWait) => {
  const { runtime, tmuxDriver, headless } = controller;
  const { alternate, stranded, holds } = runtime.route;
  const now = runtime.clock.now();
  if (stranded && runtime.session) {
    await takeRoute(runtime, { alternate: null, since: now, holds });
  }
  if (!runtime.session && current.state === 'present' && !current.pane.dead) {
    // A daemon restart left it running. The guard adopts a session only once
    // its provider can run, so an outage in the meantime would strand it.
    runtime.session = await tmuxDriver.adopt();
  }
  const all = await settingsOf(runtime);
  const alone = providerChain(all.orchestrator).size === 1 && !alternate;
  if (alone || headless.running) {
    return null;
  }
  const { provider: from } = await runtime.activeSettings();
  const outage = await outageOf(controller, all, now);
  const { route } = runtime;
  route.downSince = outage ? (route.downSince ?? now) : undefined;
  const next = await nextTarget(controller, all, { from, outage });
  if (!next) {
    return null;
  }
  const { alternate: to } = next;
  return move(controller, all, { current, from, to, outage, draftWait });
};

/**
 * Where a start by hand runs: on the configured provider when it can, so a
 * saved change applies, else on the first fallback that can.
 * @param {Orchestrator} controller - Session owner
 * @returns {Promise<ProviderRoute>} The route
 */
export const manualRoute = async controller => {
  const { runtime } = controller;
  const all = await settingsOf(runtime);
  const { provider, enabled } = all.orchestrator;
  if (!enabled) {
    throw conflict(DISABLED);
  }
  runtime.route.holds = {};
  const own = await candidate(controller, all, provider);
  if (own) {
    return directRoute();
  }
  const login = await configuredLogin(runtime, all);
  const reason = login.reason ?? 'its CLI does not start';
  let alternate;
  // Neither a short error nor a missing review is an outage.
  const waits = coolsDown(reason) || reason === UNREVIEWED;
  if (runtime.route.alternate || !waits) {
    const found = await firstCandidate(controller, all, provider);
    alternate = found?.alternate;
  }
  if (!alternate) {
    const { label } = runtime.getProvider(provider);
    throw conflict(`${label} cannot start: ${reason}`);
  }
  return { alternate, since: runtime.clock.now(), holds: {}, reason };
};
