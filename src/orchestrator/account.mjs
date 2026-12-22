import { changeAccount, WAITING } from './replacement.mjs';
import { providerReady } from './setup.mjs';

/** Check a persistent session before the guard sends another prompt.
 * @param {import('./controller.mjs').Orchestrator} controller - Active instance
 * @param {import('#config/types.d.ts').Settings['orchestrator']} settings - Policy
 * @param {import('./types.d.ts').TmuxProbe | {state:'headless'}} current - What runs now
 * @param {()=>Promise<void>} launch - Start a fresh session
 */
export async function reconcileAccount(controller, settings, current, launch) {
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
    selected.reason?.endsWith('signed out') &&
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
 */
export async function observeAccount(runtime, next) {
  const id = runtime.session?.accountId;
  if (
    id &&
    next.screen?.kind === 'login' &&
    runtime.guard.screen?.kind !== 'login'
  ) {
    await runtime.services.accounts.setError(id, 'Not signed in');
  }
  if (id && next.usageLimit && !runtime.guard.usageLimit) {
    await runtime.blameAccount(id, next.usageLimit.text, next.usageLimit);
  }
  runtime.guard = next;
  await runtime.publishUsageLimit();
}
