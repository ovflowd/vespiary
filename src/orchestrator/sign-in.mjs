import { inRotation } from '#services/account-selection.mjs';

import { SCREEN_RESTART_MIN_MS } from './constants.mjs';
import { loginStamp } from './login-stamp.mjs';

/** @import { Account } from '#services/types.d.ts' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { PaneObservation, PaneView, Session } from './types.d.ts' */

/** Follows a session that waits to sign in, until a restart would help. */
export class SignInWatch {
  /**
   * A new login of the session's own account seen on its sign-in screen, kept
   * until a later pass confirms the screen outlived it.
   *
   * @type {number | null}
   */
  #newLogin = null;

  /** The last pass showed the CLI signed out beside its live prompt. */
  #seen = false;

  /** An adopted session has shown nothing but that since it was first read. */
  #adopted = false;

  /** When the wait began: only a login written later is new to it. */
  #since = 0;

  /**
   * The key or token the session started with, by its fingerprint.
   *
   * @type {string | undefined}
   */
  #key;

  /**
   * The CLI was refused a login its account may have replaced since, so the
   * refusal says nothing about the account. Only a fresh session can tell.
   */
  untried = false;

  /**
   * The account someone signed in outside the session while it waited for that
   * login, so there is no need to see that its screen outlives the new login.
   *
   * @type {string | null}
   */
  signedIn = null;

  /** @param {OrchestratorRuntime} runtime - The shared runtime */
  constructor(runtime) {
    this.runtime = runtime;
  }

  /**
   * @param {{ adopted: boolean, accountId: string | null }} session - How the
   * session began, and on which account
   * @returns {Promise<void>}
   */
  async begin({ adopted, accountId }) {
    this.#newLogin = null;
    this.#seen = false;
    this.#adopted = adopted;
    this.#since = 0;
    this.untried = false;
    this.signedIn = null;
    const accounts = await this.runtime.services.accounts.list();
    const own = accounts.find(account => account.id === accountId);
    this.#key = own?.secret.fingerprint;
  }

  /**
   * What the guard may act on. A resumed conversation can show an old notice
   * until its first prompt lands, so one beside a live prompt counts on the
   * second pass. Until then the pass is a redraw, and typing stays blocked.
   *
   * @param {Session} session - The running session
   * @param {PaneView} view - What the pane shows
   * @param {PaneObservation} observation - The guard's inputs
   * @returns {Promise<PaneObservation>} The inputs with the account's state
   */
  async observe(session, view, observation) {
    const beside = view.ready && view.screen === 'login';
    const settled = !beside || this.#seen;
    this.#seen = beside;
    this.#adopted &&= beside;
    this.untried &&= beside;
    if (!settled) {
      return {
        ...observation,
        screen: null,
        unreadable: true,
        activity: false,
      };
    }
    if (view.screen !== 'login') {
      this.#newLogin = null;
      this.signedIn = null;
      return { ...observation, accountReady: false };
    }

    const { runtime } = this;
    const accounts = await runtime.services.accounts.list({
      provider: session.provider,
    });
    const account = accounts.find(item => item.id === session.accountId);
    const own = account?.enabled ? account : undefined;
    if (runtime.guard.screen?.kind !== 'login') {
      this.#since = runtime.clock.now();
      if (beside && own) {
        this.untried = await this.#replaced(session, own);
      }
    }
    const check = own
      ? this.#renewed(session, own)
      : this.#anotherReady(session, accounts);
    const accountReady = await check;

    return {
      ...observation,
      accountReady,
      signedIn: this.signedIn !== null,
      account: account && {
        id: account.id,
        cli: runtime.getProvider(session.provider).label,
        label: account.label,
        authKind: account.authKind,
      },
    };
  }

  /**
   * When the account's CLI login was last written.
   *
   * @param {Account} account - The account
   * @returns {Promise<number | null>} Null when it is not signed in
   */
  #stamp(account) {
    const { ctx, getProvider } = this.runtime;
    return loginStamp(ctx.paths.home, getProvider(account.provider), account);
  }

  /**
   * Whether the session's account may have another login than the one its CLI
   * was refused: a CLI keeps the login it started with, while a job or the
   * owner can write a newer one. A CLI refused right after its start was refused
   * the login that is there, even if it has rewritten the file since.
   *
   * @param {Session} session - The running session
   * @param {Account} own - Its account
   * @returns {Promise<boolean>} True when a fresh session should try first
   */
  async #replaced(session, own) {
    if (this.#adopted) {
      return true;
    }
    if (own.authKind !== 'cli_login') {
      return own.secret.fingerprint !== this.#key;
    }
    if (this.#since - session.startedAt < SCREEN_RESTART_MIN_MS) {
      return false;
    }
    const stamp = await this.#stamp(own);

    return stamp !== null && stamp > session.startedAt;
  }

  /**
   * Whether a restart would read a login of the session's own account that the
   * session was not refused. A CLI login must be written during the wait, and
   * the sign-in screen must still show on a later pass: someone who signs in
   * inside the attached pane writes the same file, and the screen is gone by
   * then, so their session is not restarted under them. A replaced key or token
   * clears the refusal. An account that cannot start a session now (signed out,
   * on a usage limit) would leave none running.
   *
   * @param {Session} session - The running session
   * @param {Account} own - Its account
   * @returns {Promise<boolean>} True when a restart would read a new login
   */
  async #renewed(session, own) {
    const { runtime } = this;
    const policy = await runtime.activeSettings();
    const { account } = await runtime.services.accounts.resolve(own.provider, {
      pinned: policy.account,
      accountFailover: policy.accountFailover,
      prefer: own.id,
    });
    if (account?.id !== own.id) {
      return false;
    }
    if (this.untried || this.signedIn === own.id) {
      return true;
    }
    if (own.authKind !== 'cli_login') {
      const { screen } = runtime.guard;
      return screen?.kind === 'login' && !screen.unconfirmed;
    }

    const stamp = await this.#stamp(own);
    if (stamp === null || stamp <= Math.max(session.startedAt, this.#since)) {
      return false;
    }
    const seen = this.#newLogin === stamp;
    this.#newLogin = stamp;

    return seen;
  }

  /**
   * Whether a session without a usable account of its own would get one with a
   * restart: an enabled account of its provider (the pinned one, when the
   * settings pin one) is signed in and not cooling down on a usage limit. A
   * `cli_login` account counts only once its login files exist, as `vespiary
   * accounts add --cli-login` enables it before anyone signs in. Read without
   * marking an account used, unlike the pick a session makes.
   *
   * @param {Session} session - The running session
   * @param {Account[]} accounts - Its provider's accounts
   * @returns {Promise<boolean>} True when a restart would pick up a login
   */
  async #anotherReady(session, accounts) {
    const settings = await this.runtime.orchestratorSettings();
    const now = this.runtime.clock.now();
    const usable = accounts.filter(
      account =>
        account.enabled &&
        (settings.account
          ? account.id === settings.account
          : inRotation(account)) &&
        (account.cooldownUntil === null || account.cooldownUntil <= now)
    );
    for (const account of usable) {
      const stamp = await this.#stamp(account);
      if (stamp !== null) {
        return true;
      }
    }

    return false;
  }
}
