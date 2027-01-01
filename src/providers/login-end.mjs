import { isVespiaryError } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';

import { FINAL_STATES } from './login-output.mjs';

/** @import { LoginSession, Manager } from './login-sessions.mjs' */
/** @import { LoginState, TestResult } from './types.d.ts' */

/**
 * Whether a session has ended.
 *
 * @param {LoginSession} session - The session
 * @returns {boolean} True once it is done, failed, expired or cancelled
 */
export const isFinal = session => FINAL_STATES.has(session.state);

/**
 * Records an audit row as the session's owner. Only the account, the method
 * and the outcome: never a link, a code or a token.
 *
 * @param {Manager} manager - The sign-ins
 * @param {LoginSession} session - The session
 * @param {string} action - The audit action
 * @returns {Promise<void>}
 */
export const auditAs = async ({ deps }, session, action) => {
  await deps.services.audit.record({
    actor: session.owner.actor,
    actorPersonId: session.owner.personId,
    tokenId: session.owner.tokenId,
    via: session.owner.via,
    action,
    target: session.account.id,
    data: { method: session.flow.method, state: session.state },
  });
};

/**
 * Stops the CLI and the polling, once.
 *
 * @param {LoginSession} session - The session
 * @param {(stage: string) => Promise<boolean>} [verifyLogin] - Verify before install
 * @returns {Promise<void>}
 */
export const release = async (session, verifyLogin) => {
  if (session.timer) {
    clearInterval(session.timer);
    session.timer = null;
  }

  const { terminal } = session;
  session.terminal = null;

  if (terminal) {
    session.stopping = (async () => {
      try {
        await terminal.stop();
        if (verifyLogin && !isFinal(session)) {
          await terminal.install?.({
            verify: verifyLogin,
            /**
             * Whether the session still owns the login.
             *
             * @returns {boolean} Whether the login can still take input for this session.
             */
            active: () => !isFinal(session),
          });
        }
      } finally {
        await terminal.cleanup?.();
      }
    })();
    try {
      await session.stopping;
    } finally {
      session.stopping = null;
    }
  } else {
    await session.stopping;
  }
};

/**
 * Ends a session in a final state and forgets it after a while.
 *
 * @param {Manager} manager - The sign-ins
 * @param {LoginSession} session - The session
 * @param {LoginState} state - The final state
 * @param {string | null} detail - Why, for people
 * @returns {Promise<void>}
 */
export const finish = async (manager, session, state, detail) => {
  // Once its account is being stored it is signed in: a cancel comes too late.
  if (session.saving) {
    await session.saving.catch(() => {});
  }

  if (isFinal(session)) {
    await session.stopping?.catch(() => {});
    return;
  }

  session.state = state;
  session.closing = true;
  session.detail = detail && scrubText(detail, 300, session.token);
  session.url = null;
  session.userCode = null;
  session.token = null;
  await release(session).catch(() => {});

  // One still starting is cleaned up by its start, once the CLI is stopped.
  if (session.first && state !== 'done' && !session.starting) {
    // The tested CLI would make the home again, so the test ends first.
    await session.testing?.catch(() => {});
    await session.first.discard();
  }

  session.closing = false;
  manager.deps.log.info(
    { accountId: session.account.id, method: session.flow.method, state },
    'provider sign-in ended'
  );
  const action =
    state === 'done' ? 'account.login.finish' : 'account.login.fail';
  await auditAs(manager, session, action).catch(() => {});
  setTimeout(() => {
    manager.sessions.delete(session.id);
  }, manager.retainMs).unref();
};

/**
 * Ends a session whose account was tested: stores a first sign-in that
 * passed, then says how the test went.
 *
 * @param {Manager} manager - The sign-ins
 * @param {LoginSession} session - The session
 * @param {TestResult} result - What the account's test said
 * @returns {Promise<void>}
 */
const conclude = async (manager, session, result) => {
  const { first } = session;

  if (first && result.ok) {
    session.saving = first.save();
    await session.saving;
    session.saving = null;
  }

  manager.deps.onFinished?.(session.account.provider);
  const detail =
    result.detail ?? (result.ok ? 'signed in' : 'the account test failed');
  await finish(manager, session, result.ok ? 'done' : 'failed', detail);
  if (result.ok) {
    manager.deps.onSignedIn?.(session.account.id);
  }
};

/** Why a sign-in ends without a word to the provider. */
const NO_OWNER = 'who started this sign-in is not an owner any more';

/**
 * Stores the token of a `token` flow while who started it is an owner still.
 * Holds because of the lock on people that `holds` takes for both.
 *
 * @param {Manager} manager - The sign-ins
 * @param {LoginSession} session - The session
 * @param {string} token - The token
 * @returns {Promise<boolean>} False when they are not
 */
const storeToken = async ({ deps }, { account, owner }, token) => {
  /** @returns {Promise<unknown>} Once the account has it */
  const store = () =>
    deps.services.accounts.update(account.id, { secret: token });

  if (owner.holds) {
    return owner.holds(store);
  }

  await store();

  return true;
};

/**
 * After the CLI succeeded: stores a `token` flow's token, then tests the
 * account the way `accounts test` does.
 *
 * @param {Manager} manager - The sign-ins
 * @param {LoginSession} session - The session
 * @returns {Promise<void>}
 */
export const verify = async (manager, session) => {
  const { accounts } = manager.deps.services;
  const { first, token } = session;
  session.state = 'verifying';
  session.token = null;
  /**
   * @param {string} [stage] - Private home for a pending login
   * @returns {Promise<{ ok: boolean; detail?: string; }>} The result of testing the staged login.
   */
  const test = stage =>
    first ? first.test(stage) : accounts.test(session.account.id, stage);
  /** @type {TestResult | undefined} */
  let result;
  await release(session, async stage => {
    // The file it installs next is no part of a transaction, so this only
    // narrows the gap.
    const holds = await session.owner.holds?.();
    if (holds === false) {
      result = { ok: false, detail: NO_OWNER };
    } else {
      result = await test(stage);
    }

    return result.ok;
  });

  // A cancel while the CLI was stopped wins: nothing is stored.
  if (isFinal(session)) {
    return;
  }

  try {
    if (session.flow.kind === 'token') {
      if (!token) {
        await finish(manager, session, 'failed', 'the CLI printed no token');

        return;
      }

      const stored = await storeToken(manager, session, token);

      if (!stored) {
        await finish(manager, session, 'failed', NO_OWNER);

        return;
      }
    }

    if (!result) {
      session.testing = test();
      result = await session.testing;
    }

    if (isFinal(session)) {
      return;
    }

    await conclude(manager, session, result);
  } catch (error) {
    session.saving = null;
    // Only storing a first sign-in fails with a reason a person can act on.
    const reason =
      first && isVespiaryError(error)
        ? error.message
        : 'could not check the sign-in';
    await finish(manager, session, 'failed', reason);
  }
};
