/**
 * The CLI's own login, which runs use while a provider has no enabled account.
 * No account keeps its limit or its sign-out, so the guard does while it runs,
 * and the route once the orchestrator left for another provider.
 */

import { retryAt } from './usage-pause.mjs';

/** @import { Account, AccountHold } from '#services/types.d.ts' */
/** @import { Outage } from './failover-types.d.ts' */
/** @import { Policy, Provider } from './provider-route.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */

/**
 * A pause left by an account or another provider says nothing about this login.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {Provider} provider - What runs, or starts next, on its CLI's login
 * @returns {Outage | null} Why that login cannot work
 */
export const loginOutage = ({ guard, signIn, clock }, provider) => {
  const now = clock.now();
  const { screen, usageLimit } = guard;
  // A newer login its CLI has not read yet is tried first.
  if (screen?.kind === 'login' && !screen.unconfirmed && !signIn.untried) {
    return { reason: 'it is signed out', until: now, failing: true };
  }
  const { login } = usageLimit ?? {};
  const own = !login || (login.provider === provider && !login.accountId);
  const until = usageLimit && own ? retryAt(usageLimit) : 0;
  return until > now
    ? { reason: 'it hit its usage limit', until, failing: true }
    : null;
};

/**
 * A terminal keeps the login it started with. A headless turn picks again.
 * @param {OrchestratorRuntime['session']} session - What runs
 * @param {string} provider - Provider
 * @returns {boolean} Whether it runs on the CLI's own login
 */
export const runsOnLogin = (session, provider) =>
  session?.provider === provider &&
  session.mode === 'tmux' &&
  !session.accountId;

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {Policy} settings - What runs, or starts next
 * @returns {Promise<{ account?: Account } & Partial<AccountHold>>} Its account,
 * none for the CLI's own login, or why it must wait
 */
export const resolveLogin = async (runtime, settings) => {
  const { services, session, route, clock, getProvider } = runtime;
  const { provider, account: pinned, accountFailover } = settings;
  const selected = await services.accounts.resolve(provider, {
    pinned,
    accountFailover,
    prefer: session?.provider === provider ? session.accountId : null,
  });
  const until = route.holds[provider]?.reset ?? 0;
  return selected.account || selected.reason || until <= clock.now()
    ? selected
    : { reason: `${getProvider(provider).label} is usage limited`, until };
};

/**
 * Whether an account takes over from the CLI's own login, as it does from
 * another account: only once that cannot work, so a conversation is kept.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {Policy} settings - What runs
 * @returns {Promise<boolean>} True when one can
 */
export const leavesLogin = async (runtime, settings) => {
  const { session, services } = runtime;
  const { provider } = settings;
  if (!session || session.accountId || !loginOutage(runtime, provider)) {
    return false;
  }
  const { account } = await resolveLogin(runtime, settings);
  if (!account) {
    return false;
  }
  const reviewed = await services.accounts.ready(provider, account.id, false);
  return reviewed;
};

/**
 * Whether an orchestrator that waits for a login, or runs nothing, would start
 * on an account.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {string} accountId - The account
 * @returns {Promise<boolean>} True when a start would use it
 */
export const startsOn = async (runtime, accountId) => {
  const { active, manualStop, session, state, guard } = runtime;
  const waits =
    !session || state === 'failed' || guard.screen?.kind === 'login';
  if (!active || manualStop || !waits) {
    return false;
  }
  const settings = await runtime.activeSettings();
  if (!settings.enabled) {
    return false;
  }
  const { account } = await resolveLogin(runtime, settings);
  return account?.id === accountId;
};
