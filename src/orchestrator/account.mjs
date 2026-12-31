import { blameLogin } from '#providers/login-files.mjs';
import { classifyFailure } from '#services/account-failure.mjs';

import { leavesLogin, resolveLogin } from './cli-login.mjs';
import { routeProvider } from './failover.mjs';
import { staleCredential } from './provider-route.mjs';
import { changeAccount, WAITING } from './replacement.mjs';
import { providerReady } from './setup.mjs';
import { endAlerts } from './start-backoff.mjs';
import { endPause, PAUSED, retryAt } from './usage-pause.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { UsageLimit } from '#providers/types.d.ts' */
/** @import { Orchestrator } from './controller.mjs' */
/** @import { HeadlessDriver } from './headless-driver.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/**
 * @import {
 *   GuardAction,
 *   GuardState,
 *   PaneObservation,
 *   Prepared,
 *   Session,
 *   TmuxProbe,
 *   UsageLimitEpisode,
 * } from './types.d.ts'
 */

const SIGNED_OUT = 'signed out';

/** Check a persistent session before the guard sends another prompt, and end
 * the alert about unsent text once it holds no account change back.
 * @param {Parameters<typeof reconcile>} args - What to check
 * @returns {Promise<boolean>}
 * Whether the persistent session is ready for delivery.
 */
export async function reconcileAccount(...args) {
  const [{ runtime }] = args;
  const { draftWait } = runtime;
  const ready = await reconcile(...args);
  if (draftWait?.alerted && !runtime.draftWait) {
    await endAlerts(
      runtime,
      'orchestrator.account_waiting',
      'No unsent text in the way any more'
    );
  }
  return ready;
}

/**
 * @param {Orchestrator} controller - Active instance
 * @param {Settings['orchestrator']} settings - Policy
 * @param {TmuxProbe | {state:'headless'}} current - What runs now
 * @returns {Promise<boolean>}
 * Whether routing can continue after inspecting the current account.
 */
async function reconcile(controller, settings, current) {
  const { runtime } = controller;
  const { draftWait } = runtime;
  runtime.draftWait = null;
  if (runtime.lastError?.startsWith(WAITING)) {
    runtime.lastError = null;
  }
  const routed = await routeProvider(controller, current, draftWait);
  if (routed !== null) {
    return routed;
  }
  const { session } = runtime;
  const active = await runtime.activeSettings();
  const kept = await (session?.accountId
    ? keepsSession(runtime, session, active)
    : keepsLogin(runtime, active));
  return (
    kept ?? changeAccount(controller, settings, { session, current, draftWait })
  );
}

/** The CLI's own login has no account to change, only one to leave it for.
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {Settings['orchestrator']} active - What runs
 * @returns {Promise<boolean|null>} Whether the guard goes on, null to change
 */
async function keepsLogin(runtime, active) {
  // The guard itself restarts a session that waits to sign in.
  const waits = runtime.guard.screen?.kind === 'login';
  const leaves = await leavesLogin(runtime, active);
  return leaves && !waits ? null : providerReady(runtime, active);
}

/** @param {OrchestratorRuntime} runtime - Active session
 * @param {Session} session - What it runs on
 * @param {Settings['orchestrator']} active - Its policy
 * @returns {Promise<boolean|null>} Whether the guard goes on, null to change
 */
async function keepsSession(runtime, session, active) {
  const selected = await resolveLogin(runtime, active);
  if (
    selected.reason?.endsWith(SIGNED_OUT) &&
    runtime.guard.screen?.kind === 'login'
  ) {
    runtime.lastError = selected.reason;
    await runtime.setState('needs_login', { reason: selected.reason });
    return false;
  }
  // With nowhere to move, a limit or cooldown is the guard's to wait out.
  if (selected.reason) {
    const keeps = await keepsAccount(runtime, session, active);
    if (keeps) {
      return true;
    }
  }
  return selected.account?.id === session.accountId &&
    !staleCredential(session, selected.account)
    ? providerReady(runtime, active)
    : null;
}

/** Let another account or provider take over from a session that just hit its
 * limit, before anyone is told of a pause that would end at once.
 * @param {Orchestrator} controller - Active instance
 * @param {GuardAction[]} actions - What the guard asks for
 * @returns {Promise<boolean>} Whether they still apply: the session goes on
 */
export async function pauseStands(controller, actions) {
  if (!actions.some(item => item.type === 'alert' && item.kind === PAUSED)) {
    return true;
  }
  const { runtime, probe } = controller;
  const { session } = runtime;
  const current = await probe.check();
  if (current.state !== 'unknown') {
    const settings = await runtime.orchestratorSettings();
    await reconcileAccount(controller, settings, current);
  }
  const stands = runtime.session === session;
  if (stands && runtime.guard.usageLimit) {
    runtime.guard.usageLimit.announced = true;
  }
  return stands;
}

/** @param {OrchestratorRuntime} runtime - Active session
 * @param {{provider:string,accountId?:string|null}} session - What it runs on
 * @param {{account:string|null,accountFailover?:boolean}} policy - Pin now
 * @returns {Promise<boolean>} Whether the pin still allows it and it is enabled
 */
async function keepsAccount({ services }, { provider, accountId }, policy) {
  const { account, accountFailover } = policy;
  if (account && !accountFailover && account !== accountId) {
    return false;
  }
  const providers = await services.settings.get('providers');
  const config = providers[/** @type {keyof typeof providers} */ (provider)];
  if (config?.enabled === false) {
    return false;
  }
  const enabled = await services.accounts.list({ provider, enabled: true });
  if (!enabled.some(item => item.id === accountId)) {
    return false;
  }
  const ready = await services.accounts.ready(provider, accountId ?? null);
  return ready;
}

/** Someone signed in inside the session itself: its account needs no attention
 * any more. After a failover that account can have an error of its own, which
 * stays.
 * @param {OrchestratorRuntime} runtime - Active session
 */
async function clearRefusal({ services, session }) {
  if (!session?.accountId) {
    return;
  }
  const { account } = await services.accounts.resolve(session.provider, {
    pinned: session.accountId,
  });
  if (account?.lastErrorClass === 'auth') {
    await services.accounts.setError(account.id, null);
  }
}

/** @param {OrchestratorRuntime} runtime - Active session
 * @param {GuardState} next - Updated guard
 * @param {PaneObservation} observation - What the pane
 * shows, with the account its CLI waits to sign in
 */
async function observeSignIn(runtime, next, { account, unconfirmed = false }) {
  const before = runtime.guard.screen;
  const waited = before?.kind === 'login';
  const { screen } = next;
  const waits = screen?.kind === 'login';
  if (waited && !waits) {
    if (runtime.lastError?.endsWith(SIGNED_OUT)) {
      runtime.lastError = null;
    }
    await clearRefusal(runtime);
  }
  if (!waits || (waited && !before.unconfirmed)) {
    return;
  }
  next.screen = { ...screen, unconfirmed };
  if (unconfirmed || !account) {
    return;
  }
  runtime.lastError ??= `account ${account.label} is ${SIGNED_OUT}`;
  if (!runtime.signIn.untried) {
    await runtime.services.accounts.setError(account.id, 'Not signed in');
  }
}

/** @param {OrchestratorRuntime} runtime - Active session
 * @param {GuardState} next - Updated guard
 * @param {PaneObservation} observation - What the pane
 * shows
 */
export async function observeAccount(runtime, next, observation) {
  const { session } = runtime;
  await observeSignIn(runtime, next, observation);
  const { usageLimit } = next;
  const known = runtime.guard.usageLimit;
  if (
    session &&
    usageLimit &&
    (!known || usageLimit.retryAt !== known.retryAt)
  ) {
    const { provider, accountId, credential: held } = session;
    usageLimit.login = { provider, accountId };
    if (accountId) {
      await runtime.blameAccount({ id: accountId, held }, usageLimit.text, {
        ...usageLimit,
        resetsAt: retryAt(usageLimit),
      });
    }
  }
  runtime.guard = next;
  await runtime.publishUsageLimit();
}

/** Keep a saved pause only for the login that was refused: another provider or
 * account has a limit of its own.
 * @param {OrchestratorRuntime} runtime - Starting session
 * @param {string} provider - Its provider
 * @param {string|null} [accountId] - Its account, once chosen
 * @returns {Promise<UsageLimitEpisode|null>} The pause that goes on
 */
export async function carryPause(runtime, provider, accountId) {
  const login = runtime.guard.usageLimit?.login;
  if (
    login &&
    (login.provider !== provider ||
      (accountId !== undefined && login.accountId !== accountId))
  ) {
    await endPause(runtime);
  }
  return runtime.guard.usageLimit;
}

/** Carry a saved pause into a headless session, whose first turn picks the
 * account only later.
 * @param {OrchestratorRuntime} runtime - Starting session
 * @param {Settings['orchestrator']} settings - Policy
 * @param {string|null} [prefer] - Account of the conversation it resumes
 * @returns {Promise<UsageLimitEpisode | null>}
 * The retained pause episode, if the selected route is still paused.
 */
export async function startPause(runtime, settings, prefer) {
  const { provider, account: pinned, accountFailover } = settings;
  const { account, reason } = await runtime.services.accounts.resolve(
    provider,
    { pinned, accountFailover, prefer }
  );
  return carryPause(
    runtime,
    provider,
    reason ? undefined : (account?.id ?? null)
  );
}

/** Blame the account of a failed headless turn, unless the turn was refused a
 * login that was renewed meanwhile: the next turn tries the new one. The turn's
 * own CLI may have renewed it too, so a second refusal in a row counts.
 * @param {HeadlessDriver} driver - Its driver
 * @param {Prepared} prepared - What the turn ran with
 * @param {{ error: string, signedOut: boolean }} failed - Why, and whether the
 * provider refused the login
 * @param {UsageLimit | null} limited - The usage limit it hit
 */
export async function blameTurn(
  driver,
  prepared,
  { error, signedOut },
  limited
) {
  const { adapter, account, logins } = prepared;
  if (!account) {
    return;
  }
  const { runtime } = driver;
  const again = driver.renewed === account.id;
  const refused = !limited && signedOut;
  const kind = classifyFailure(error);
  // Its words alone can quote another service.
  const said = kind === 'auth' ? 'other' : kind;
  const renewed = await blameLogin(
    account.home,
    { adapter, tried: refused && !again ? logins : null },
    () =>
      runtime.blameAccount(
        { id: account.id, held: account.fingerprint },
        error,
        limited,
        refused ? 'auth' : said
      )
  );
  driver.renewed = renewed ? account.id : null;
}
