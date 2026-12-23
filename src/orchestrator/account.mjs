import { usageLimitOf } from '#providers/limits.mjs';
import { blameLogin } from '#providers/login-files.mjs';
import { classifyFailure } from '#services/account-failure.mjs';

import { changeAccount, WAITING } from './replacement.mjs';
import { providerReady } from './setup.mjs';
import { endAlerts } from './start-backoff.mjs';
import { dropPause, retryAt } from './usage-pause.mjs';

const SIGNED_OUT = 'signed out';

/** Check a persistent session before the guard sends another prompt, and end
 * the alert about unsent text once it holds no account change back.
 * @param {Parameters<typeof reconcile>} args - What to check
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
 * @param {import('./controller.mjs').Orchestrator} controller - Active instance
 * @param {import('#config/types.d.ts').Settings['orchestrator']} settings - Policy
 * @param {import('./types.d.ts').TmuxProbe | {state:'headless'}} current - What runs now
 * @param {()=>Promise<void>} launch - Start a fresh session
 */
async function reconcile(controller, settings, current, launch) {
  const { runtime } = controller;
  const { session, draftWait } = runtime;
  runtime.draftWait = null;
  if (runtime.lastError?.startsWith(WAITING)) {
    runtime.lastError = null;
  }
  const active = await runtime.activeSettings();
  if (!session?.accountId) {
    return providerReady(runtime, active);
  }
  const selected = await runtime.services.accounts.resolve(session.provider, {
    pinned: active.account,
    accountFailover: active.accountFailover,
    prefer: session.accountId,
  });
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
  if (selected.account?.id === session.accountId) {
    return providerReady(runtime, active);
  }
  return changeAccount(controller, settings, {
    session,
    current,
    launch,
    draftWait,
  });
}

/** @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Active session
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

/** @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Active session
 * @param {import('./types.d.ts').GuardState} next - Updated guard
 * @param {import('./types.d.ts').PaneObservation['account']} account - The
 * account its CLI waits to sign in
 */
async function observeSignIn(runtime, next, account) {
  const waited = runtime.guard.screen?.kind === 'login';
  const waits = next.screen?.kind === 'login';
  if (waited && !waits && runtime.lastError?.endsWith(SIGNED_OUT)) {
    runtime.lastError = null;
  }
  if (waited || !waits || !account) {
    return;
  }
  runtime.lastError ??= `account ${account.label} is ${SIGNED_OUT}`;
  if (!runtime.signIn.untried) {
    await runtime.services.accounts.setError(account.id, 'Not signed in');
  }
}

/** @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Active session
 * @param {import('./types.d.ts').GuardState} next - Updated guard
 * @param {import('./types.d.ts').PaneObservation['account']} [account] - The
 * account its CLI waits to sign in
 */
export async function observeAccount(runtime, next, account) {
  const { session } = runtime;
  await observeSignIn(runtime, next, account);
  const { usageLimit } = next;
  const known = runtime.guard.usageLimit;
  if (
    session &&
    usageLimit &&
    (!known || usageLimit.retryAt !== known.retryAt)
  ) {
    const { provider, accountId } = session;
    usageLimit.login = { provider, accountId };
    if (accountId) {
      await runtime.blameAccount(accountId, usageLimit.text, {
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
 * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Starting session
 * @param {string} provider - Its provider
 * @param {string|null} [accountId] - Its account, once chosen
 * @returns {Promise<import('./types.d.ts').UsageLimitEpisode|null>} The pause that goes on
 */
export async function carryPause(runtime, provider, accountId) {
  const login = runtime.guard.usageLimit?.login;
  if (
    login &&
    (login.provider !== provider ||
      (accountId !== undefined && login.accountId !== accountId))
  ) {
    await dropPause(runtime);
  }
  return runtime.guard.usageLimit;
}

/** Carry a saved pause into a headless session, whose first turn picks the
 * account only later.
 * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Starting session
 * @param {import('#config/types.d.ts').Settings['orchestrator']} settings - Policy
 * @param {string|null} [prefer] - Account of the conversation it resumes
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
 * @param {import('./headless-driver.mjs').HeadlessDriver} driver - Its driver
 * @param {import('./types.d.ts').Prepared} prepared - What the turn ran with
 * @param {string} error - Why it failed
 */
export async function blameTurn(driver, { adapter, account, logins }, error) {
  if (!account) {
    return;
  }
  const { runtime, limited } = driver;
  const again = driver.renewed === account.id;
  const signedOut = !limited && classifyFailure(error) === 'auth';
  const renewed = await blameLogin(
    account.home,
    { adapter, tried: signedOut && !again ? logins : null },
    () => runtime.blameAccount(account.id, error, limited)
  );
  driver.renewed = renewed ? account.id : null;
}

/** Read the limit a headless turn hit. Any other failure ends a pause, so the
 * guard's usual wakes take over.
 * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Active session
 * @param {string} error - Why the turn failed
 * @param {string} provider - What it ran on
 * @param {{id:string}|null} account - Its account
 */
export async function turnLimit(runtime, error, provider, account) {
  const limit = usageLimitOf(error, runtime.clock.now());
  if (!limit && runtime.guard.usageLimit) {
    await dropPause(runtime);
    await runtime.publishUsageLimit();
  }
  return (
    limit && { ...limit, login: { provider, accountId: account?.id ?? null } }
  );
}
