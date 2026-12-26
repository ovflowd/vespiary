import { cliMissing, missingCliMessage } from '#core/cli-missing.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { scrubText } from '#core/scrub.mjs';

import {
  LOGIN_MAX_ACTIVE,
  LOGIN_POLL_MS,
  LOGIN_RETAIN_MS,
  LOGIN_TIMEOUT_MS,
} from './constants.mjs';
import { pickFlow, startCli } from './login-cli.mjs';
import { readLoginOutput, viewOf } from './login-output.mjs';
import { getProvider } from './registry.mjs';

/** @import { TestResult } from './types.d.ts' */
/** @import { Logger } from 'pino' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { SignInLink } from '#core/qr.mjs' */
/** @import { Clock } from '#core/types.d.ts' */
/** @import { Account, Services } from '#services/types.d.ts' */
/**
 * @import {
 *   LoginFlow,
 *   LoginOutput,
 *   LoginOwner,
 *   LoginSessionView,
 *   LoginStartOptions,
 *   LoginState,
 *   LoginTerminal,
 *   LoginTerminalFactory,
 *   ProviderAdapter,
 *   ProviderSettings,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} LoginSessionsDeps
 * @property {string} [node] - Node name
 * @property {Pick<Services, 'accounts' | 'audit'>} services - Accounts to
 * test and update, and the audit log
 * @property {Pick<Logger, 'info' | 'warn'>} log - The daemon's logger
 * @property {Clock} clock - The clock
 * @property {string} home - VESPIARY_HOME
 * @property {() => Promise<Record<string, ProviderSettings>>} providers - The
 * `providers` settings section
 * @property {LoginTerminalFactory} terminals - Starts a sign-in's CLI
 * @property {(provider: string) => void} [onFinished] - Called when a sign-in
 * changed what the provider's login looks like
 * @property {(accountId: string) => void} [onSignedIn] - Called once an
 * account is signed in and its login is where its runs read it
 * @property {NodeJS.ProcessEnv} [env] - The daemon's environment
 * @property {number} [pollMs] - How often the output is read
 * @property {number} [timeoutMs] - How long a sign-in may wait
 * @property {number} [retainMs] - How long a finished one stays readable
 */

/**
 * @typedef {object} LoginSession
 * @property {string} id - The session id, unguessable
 * @property {Account} account - The account it signs in
 * @property {ProviderAdapter} adapter - Its provider
 * @property {LoginFlow} flow - The flow it runs
 * @property {LoginOwner} owner - Who started it
 * @property {LoginState} state - Where it is
 * @property {string | null} url - The verification link, while waiting
 * @property {string | null} userCode - The device code, while waiting
 * @property {string | null} detail - Why it failed, or the test's detail
 * @property {number} startedAt - When it started
 * @property {number} expiresAt - When it gives up
 * @property {number | null} succeededAt - When the CLI said it succeeded
 * @property {string | null} token - A `token` flow's token, until stored
 * @property {boolean} codeSent - Whether a pasted code went in
 * @property {boolean} busy - Whether a tick is running
 * @property {boolean} starting - Whether its CLI is still being started; the
 * account stays taken until it is, even when the session was cancelled
 * @property {string} command - Resolved executable
 * @property {Promise<void> | null} stopping - Outstanding terminal cleanup
 * @property {LoginTerminal | null} terminal - The CLI, while it runs
 * @property {NodeJS.Timeout | null} timer - The poll timer
 */

/** States a sign-in does not leave. */
const FINAL_STATES = new Set(['done', 'failed', 'expired', 'cancelled']);

/** How long the CLI may take to exit after it said it succeeded. */
const SUCCESS_EXIT_GRACE_MS = 5_000;

/**
 * Whether a session has ended.
 *
 * @param {LoginSession} session - The session
 * @returns {boolean} True once it is done, failed, expired or cancelled
 */
const isFinal = session => FINAL_STATES.has(session.state);

/**
 * @typedef {object} Manager
 * @property {LoginSessionsDeps} deps - The dependencies
 * @property {Map<string, LoginSession>} sessions - Sessions by id
 * @property {number} retainMs - How long a finished one stays readable
 */

/**
 * Records an audit row as the session's owner. Only the account, the method
 * and the outcome: never a link, a code or a token.
 *
 * @param {Manager} manager - The sign-ins
 * @param {LoginSession} session - The session
 * @param {string} action - The audit action
 * @returns {Promise<void>}
 */
const auditAs = async ({ deps }, session, action) => {
  await deps.services.audit.record({
    actor: session.owner.actor,
    actorPersonId: session.owner.personId,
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
const release = async (session, verifyLogin) => {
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
             * @returns {boolean}
             * Whether the login can still take input for this session.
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
const finish = async (manager, session, state, detail) => {
  if (isFinal(session)) {
    await session.stopping?.catch(() => {});
    return;
  }

  session.state = state;
  session.detail = detail && scrubText(detail, 300, session.token);
  session.url = null;
  session.userCode = null;
  session.token = null;
  await release(session).catch(() => {});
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
 * After the CLI succeeded: stores a `token` flow's token, then tests the
 * account the way `accounts test` does.
 *
 * @param {Manager} manager - The sign-ins
 * @param {LoginSession} session - The session
 * @returns {Promise<void>}
 */
const verify = async (manager, session) => {
  const { accounts } = manager.deps.services;
  session.state = 'verifying';
  const { token } = session;
  session.token = null;
  /** @type {TestResult | undefined} */
  let result;
  await release(session, async stage => {
    result = await accounts.test(session.account.id, stage);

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

      await accounts.update(session.account.id, { secret: token });
    }

    if (!result) {
      result = await accounts.test(session.account.id);
    }

    if (isFinal(session)) {
      return;
    }

    manager.deps.onFinished?.(session.account.provider);
    const detail =
      result.detail ?? (result.ok ? 'signed in' : 'the account test failed');
    await finish(manager, session, result.ok ? 'done' : 'failed', detail);
    if (result.ok) {
      manager.deps.onSignedIn?.(session.account.id);
    }
  } catch {
    await finish(manager, session, 'failed', 'could not check the sign-in');
  }
};

/**
 * Why a CLI that exited without succeeding failed.
 *
 * @param {{ code: number | null }} exit - How it exited
 * @returns {string} The reason
 */
const exitDetail = exit =>
  exit.code === null
    ? 'the CLI could not start or was killed'
    : `the CLI exited with code ${exit.code} before the sign-in finished`;

/**
 * What a session that shows its link waits for. A device link shows even
 * before its code is read: device links often carry the code, and a code
 * printed in an unexpected shape must not hide the link for the whole
 * sign-in. A flow that takes a pasted code waits for it only once the CLI
 * asks for it, since a code typed before its input field is drawn is lost;
 * until then the person can already open the link.
 *
 * @param {LoginFlow} flow - The flow
 * @param {LoginOutput} output - What the CLI showed
 * @returns {LoginState} `waiting_for_user` or `waiting_for_code`
 */
const waitingState = (flow, output) => {
  if (flow.kind === 'device' || (flow.pastePrompt && !output.wantsCode)) {
    return 'waiting_for_user';
  }

  return 'waiting_for_code';
};

/**
 * Moves a waiting session on with what the CLI showed. Once it waits for a
 * code it keeps waiting: each tick reads only the screen as drawn now, and a
 * redraw or a partly captured frame can hide the CLI's prompt for a moment.
 *
 * @param {LoginSession} session - The session
 * @param {LoginOutput} output - What it showed
 * @returns {void}
 */
const advance = (session, output) => {
  session.url = output.url ?? session.url;
  session.userCode = output.userCode ?? session.userCode;

  if (
    session.codeSent ||
    !session.url ||
    session.state === 'waiting_for_code'
  ) {
    return;
  }

  session.state = waitingState(session.flow, output);
};

/**
 * Whether the CLI is through: it said it succeeded (a `token` flow: printed
 * its token) and exited, or had a moment to exit, since it may still be
 * writing its login when it prints success.
 *
 * @param {LoginSession} session - The session
 * @param {LoginOutput} output - What it showed
 * @param {{ now: number, exited: boolean }} at - The time, and whether the
 * CLI exited
 * @returns {boolean} True when the sign-in can be checked
 */
const settled = (session, output, { now, exited }) => {
  session.token = output.token ?? session.token;
  const succeeded =
    session.flow.kind === 'token' ? Boolean(session.token) : output.succeeded;

  if (succeeded && session.succeededAt === null) {
    session.succeededAt = now;
  }

  return (
    session.succeededAt !== null &&
    (exited || now - session.succeededAt >= SUCCESS_EXIT_GRACE_MS)
  );
};

/**
 * One look at a session's CLI.
 *
 * @param {Manager} manager - The sign-ins
 * @param {LoginSession} session - The session
 * @returns {Promise<void>}
 */
const tick = async (manager, session) => {
  const { terminal } = session;

  // `verify` releases the terminal, so a session it checks is skipped.
  if (isFinal(session) || !terminal) {
    return;
  }

  const now = manager.deps.clock.now();

  if (now >= session.expiresAt) {
    await finish(manager, session, 'expired', 'the sign-in timed out');

    return;
  }

  const raw = await terminal.read();
  const exit = await terminal.exit();
  if (isFinal(session)) {
    return;
  }
  const output = readLoginOutput(session.flow, raw);

  if (exit && cliMissing(exit, session.command)) {
    await finish(
      manager,
      session,
      'failed',
      missingCliMessage(session.adapter.label, manager.deps.node)
    );
  } else if (output.failure) {
    await finish(manager, session, 'failed', output.failure);
  } else if (
    settled(session, output, { now, exited: exit !== null }) ||
    (exit?.code === 0 && session.flow.kind !== 'token')
  ) {
    await verify(manager, session);
  } else if (exit) {
    await finish(manager, session, 'failed', exitDetail(exit));
  } else {
    advance(session, output);
  }
};

/**
 * Runs `tick` unless one is already running, and fails the session on an
 * unexpected error rather than leaving it hanging.
 *
 * @param {Manager} manager - The sign-ins
 * @param {LoginSession} session - The session
 * @returns {Promise<void>}
 */
const guardedTick = async (manager, session) => {
  if (session.busy) {
    return;
  }

  session.busy = true;

  try {
    await tick(manager, session);
  } catch (error) {
    const reason = /** @type {Error} */ (error).message;
    await finish(manager, session, 'failed', `the sign-in stopped: ${reason}`);
  } finally {
    session.busy = false;
  }
};

/**
 * The session of an id, if its owner asks.
 *
 * @param {Manager} manager - The sign-ins
 * @param {string} id - The session id
 * @param {LoginOwner} owner - Who asks
 * @returns {LoginSession} The session
 */
const owned = ({ sessions }, id, owner) => {
  const session = sessions.get(id);

  // Another admin gets the same answer as for no session at all.
  if (!session || session.owner.key !== owner.key) {
    throw notFound(`no sign-in ${id}`);
  }

  return session;
};

/**
 * Whether a session holds its account: it runs, or its CLI is still being
 * started or stopped.
 *
 * @param {LoginSession} session - The session
 * @returns {boolean} True while it holds the account
 */
const occupies = session =>
  !isFinal(session) || session.starting || session.stopping !== null;

/**
 * The running sign-in of an account, if any.
 *
 * @param {Manager} manager - The sign-ins
 * @param {string} accountId - The account
 * @returns {LoginSession | undefined} The session
 */
const activeFor = ({ sessions }, accountId) =>
  [...sessions.values()].find(
    item => item.account.id === accountId && !isFinal(item)
  );

/**
 * Cancels the caller's own running sign-in of an account, so a retry after a
 * lost CLI or a reloaded tab starts over instead of meeting a conflict. A
 * session still starting, or someone else's, is left alone.
 *
 * @param {Manager} manager - The sign-ins
 * @param {Account} account - The account
 * @param {LoginOwner} owner - Who starts the new one
 * @returns {Promise<void>}
 */
const replaceOwn = async (manager, account, owner) => {
  const previous = activeFor(manager, account.id);

  if (previous && previous.owner.key === owner.key && !previous.starting) {
    await finish(manager, previous, 'cancelled', 'replaced by a new sign-in');
  }
};

/**
 * Refuses a second sign-in of an account, and more than a node should run.
 *
 * @param {Manager} manager - The sign-ins
 * @param {Account} account - The account to sign in
 * @returns {void}
 */
const assertRoom = ({ sessions }, account) => {
  const active = [...sessions.values()].filter(occupies);

  if (active.some(item => item.account.id === account.id)) {
    throw conflict(
      `a sign-in for ${account.id} is already running: cancel it with \`vespiary accounts login ${account.id} --cancel\` or from the dashboard`
    );
  }

  if (active.length >= LOGIN_MAX_ACTIVE) {
    throw conflict('too many sign-ins are running on this node');
  }
};

/**
 * Starts signing an account in.
 *
 * @param {Manager & { pollMs: number, timeoutMs: number }} manager - The
 * sign-ins and their timings
 * @param {Account} account - The account
 * @param {LoginStartOptions} options - The method and who
 * starts it
 * @returns {Promise<LoginSessionView>} The new session
 */
const start = async (manager, account, { method, owner }) => {
  const { deps } = manager;
  const flow = pickFlow(account, method);
  await replaceOwn(manager, account, owner);
  assertRoom(manager, account);
  const now = deps.clock.now();
  /** @type {LoginSession} */
  const session = {
    id: `login_${randomToken(16)}`,
    account,
    adapter: getProvider(account.provider),
    flow,
    owner,
    state: 'starting',
    url: null,
    userCode: null,
    detail: null,
    startedAt: now,
    expiresAt: now + manager.timeoutMs,
    succeededAt: null,
    token: null,
    codeSent: false,
    busy: false,
    starting: true,
    command: '',
    stopping: null,
    terminal: null,
    timer: null,
  };
  // Taken before the first await, so a concurrent start meets a conflict.
  manager.sessions.set(session.id, session);
  /** @type {LoginTerminal} */
  let terminal;

  try {
    const started = await startCli(deps, account, flow);
    terminal = started.terminal;
    session.command = started.command;
  } catch (error) {
    manager.sessions.delete(session.id);
    throw error;
  }

  if (isFinal(session)) {
    session.terminal = terminal;
    await release(session).catch(() => {});
    session.starting = false;

    return viewOf(session);
  }

  session.terminal = terminal;
  session.starting = false;
  session.timer = setInterval(() => {
    void guardedTick(manager, session);
  }, manager.pollMs);
  session.timer.unref();
  deps.log.info(
    { accountId: account.id, method: flow.method },
    'provider sign-in started'
  );
  await auditAs(manager, session, 'account.login.start');

  return viewOf(session);
};

/**
 * Types the code the sign-in page showed into the CLI. The CLI is still read
 * while it checks the code; its output says whether the code worked.
 *
 * @param {Manager} manager - The sign-ins
 * @param {{ id: string, owner: LoginOwner, code: string }} input - The
 * session, who asks and the code
 * @returns {Promise<LoginSessionView>} The session
 */
const submitCode = async (manager, { id, owner, code }) => {
  const session = owned(manager, id, owner);
  const { flow, terminal } = session;

  if (session.state !== 'waiting_for_code' || !terminal) {
    throw conflict(`sign-in ${id} is not waiting for a code`);
  }

  if (!flow.pasteCode?.test(code)) {
    throw invalid('that does not look like the code the sign-in page shows');
  }

  session.codeSent = true;
  session.state = 'verifying';
  session.url = null;
  await terminal.writeLine(code);

  return viewOf(session);
};

/**
 * The sign-ins this node runs: one per account at a time, each a CLI the
 * daemon drives as its own user in the account's home, read only for the
 * link, the code and the outcome.
 *
 * @param {LoginSessionsDeps} deps - Services, logger, clock, settings and the
 * terminal factory
 * @returns {{ start: (account: Account, options: LoginStartOptions) =>
 * Promise<LoginSessionView>;
 * get: (id: string, owner: LoginOwner) => LoginSessionView;
 * link(id: string, owner: LoginOwner): SignInLink;
 * submitCode: (id: string, owner: LoginOwner, code: string) =>
 * Promise<LoginSessionView>;
 * cancel(id: string, owner: LoginOwner): Promise<LoginSessionView>;
 * cancelAccount(accountId: string): Promise<LoginSessionView>;
 * stopAll(): Promise<void>;
 * }} The in-memory login session operations.
 */
export const createLoginSessions = deps => {
  const manager = {
    deps,
    sessions: /** @type {Map<string, LoginSession>} */ (new Map()),
    pollMs: deps.pollMs ?? LOGIN_POLL_MS,
    timeoutMs: deps.timeoutMs ?? LOGIN_TIMEOUT_MS,
    retainMs: deps.retainMs ?? LOGIN_RETAIN_MS,
  };

  return {
    /**
     * Starts signing an account in.
     *
     * @param {Account} account - The account
     * @param {LoginStartOptions} options - The method
     * and who starts it
     * @returns {Promise<LoginSessionView>} The new session
     */
    start: (account, options) => start(manager, account, options),

    /**
     * A sign-in, as its owner reads it.
     *
     * @param {string} id - The session id
     * @param {LoginOwner} owner - Who asks
     * @returns {LoginSessionView} The session
     */
    get: (id, owner) => viewOf(owned(manager, id, owner)),

    /**
     * The link a sign-in shows its owner now, with the hosts its flow takes
     * links from, for its QR code.
     *
     * @param {string} id - The session id
     * @param {LoginOwner} owner - Who asks
     * @returns {SignInLink} The link and hosts
     * @throws {VespiaryError} E_CONFLICT while it shows no link
     */
    link(id, owner) {
      const session = owned(manager, id, owner);
      const { url } = viewOf(session);

      if (!url) {
        throw conflict(`sign-in ${id} shows no link now`);
      }

      return { url, hosts: session.flow.urlHosts };
    },

    /**
     * Types the code the sign-in page showed into the CLI.
     *
     * @param {string} id - The session id
     * @param {LoginOwner} owner - Who asks
     * @param {string} code - The code
     * @returns {Promise<LoginSessionView>} The session
     */
    submitCode: (id, owner, code) => submitCode(manager, { id, owner, code }),

    /**
     * Cancels a sign-in and stops its CLI.
     *
     * @param {string} id - The session id
     * @param {LoginOwner} owner - Who asks
     * @returns {Promise<LoginSessionView>} The session
     */
    async cancel(id, owner) {
      const session = owned(manager, id, owner);
      await finish(manager, session, 'cancelled', 'cancelled');

      return viewOf(session);
    },

    /**
     * Cancels the running sign-in of an account, whoever started it: the way
     * out when the one following it is gone (another admin's CLI, a closed
     * tab). The answer carries no link or code, since a finished session
     * shows none.
     *
     * @param {string} accountId - The account
     * @returns {Promise<LoginSessionView>} The cancelled session
     */
    async cancelAccount(accountId) {
      const session = activeFor(manager, accountId);

      if (!session) {
        throw notFound(`no sign-in of ${accountId} is running`);
      }

      await finish(manager, session, 'cancelled', 'cancelled');

      return viewOf(session);
    },

    /**
     * Stops every running sign-in, for the daemon's shutdown.
     *
     * @returns {Promise<void>}
     */
    async stopAll() {
      for (const session of manager.sessions.values()) {
        await finish(manager, session, 'cancelled', 'the daemon stopped');
      }
    },
  };
};

/** @typedef {ReturnType<typeof createLoginSessions>} LoginSessions */
