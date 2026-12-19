import { cooldownUntil, usageLimitOf } from '#providers/limits.mjs';

/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { GuardState, LimitNotice, PaneView, Session } from './types.d.ts' */
/** @import { UsageLimit } from '#providers/types.d.ts' */

/**
 * Keep a saved pause only for its owner. Automatic headless selection may
 * have to wait for the reset before it can identify an account.
 * @param {GuardState} guard - The persisted guard
 * @param {string} provider - Active provider
 * @param {string | null} [accountId] - Selected account, undefined before selection
 * @param {string | null} [previousAccount] - Last launch for a pre-upgrade pause
 * @returns {UsageLimit | null} The notice without the guard's retry bookkeeping
 */
export const restoreLimit = (guard, provider, accountId, previousAccount) => {
  const pause = guard.usageLimit;
  if (pause && !pause.owner && previousAccount !== undefined) {
    pause.owner = { provider, accountId: previousAccount };
  }
  const owner = pause?.owner;
  if (
    (owner && owner.provider !== provider) ||
    (accountId !== undefined && owner?.accountId !== accountId)
  ) {
    guard.usageLimit = null;
    return null;
  }
  return pause && { text: pause.text, resetsAt: pause.resetsAt };
};

/**
 * Anchor an untimed retry to the refusal, even when it extends an older pause.
 * @param {UsageLimit} limit - A new refusal
 * @param {Pick<Session, 'provider' | 'accountId'>} owner - Session that received it
 * @param {number} now - When the provider replied
 * @returns {LimitNotice} The guard's notice
 */
const notice = (limit, { provider, accountId }, now) => {
  const resetsAt =
    limit.resetsAt !== null && limit.resetsAt > now ? limit.resetsAt : null;
  return {
    text: limit.text,
    resetsAt,
    owner: { provider, accountId },
    fallbackAt: resetsAt === null ? cooldownUntil(limit, now) : undefined,
  };
};

/**
 * A different turn failure ends the pause without announcing a recovery.
 * @param {OrchestratorRuntime} runtime - The active controller
 * @param {string} error - The completed turn's error
 * @param {string} provider - Provider of the turn
 * @param {string} [account] - Selected account
 * @returns {LimitNotice | null} The new notice, if any
 */
export const turnLimit = (runtime, error, provider, account) => {
  const now = runtime.clock.now();
  const limit = usageLimitOf(error, now);
  if (!limit) {
    runtime.guard.usageLimit = null;
    return null;
  }
  return notice(limit, { provider, accountId: account ?? null }, now);
};

/**
 * A redraw must not move a relative or time-only reset into the future.
 * @param {LimitNotice | null} previous - The previous refusal
 * @param {PaneView} view - Current pane
 * @param {Session} session - Running session
 * @param {number} now - Time of observation
 * @returns {LimitNotice | null} The latest refusal, with its original deadline
 */
export const paneLimit = (previous, view, session, now) => {
  if (!view.limited) {
    return null;
  }
  if (
    previous?.text === view.limited.text &&
    (view.replyKey === undefined || previous.replyKey === view.replyKey)
  ) {
    return previous;
  }
  return { ...notice(view.limited, session, now), replyKey: view.replyKey };
};
