import { cliMissing, missingCliMessage } from '#core/cli-missing.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';

import {
  LOGIN_MAX_ACTIVE,
  LOGIN_POLL_MS,
  LOGIN_RETAIN_MS,
  LOGIN_TIMEOUT_MS,
} from './constants.mjs';
import { pickFlow, startCli } from './login-cli.mjs';
import { auditAs, finish, isFinal, release, verify } from './login-end.mjs';
import {
  advance,
  exitDetail,
  readLoginOutput,
  settled,
  viewOf,
} from './login-output.mjs';
import { getProvider } from './registry.mjs';

/** @import { Logger } from 'pino' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { SignInLink } from '#core/qr.mjs' */
/** @import { Clock } from '#core/types.d.ts' */
/** @import { Account, Services } from '#services/types.d.ts' */
/**
 * @import {
 *   FirstLogin,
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
 *   TestResult,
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
 * @property {FirstLogin | null} first - What stores the account once it
 * works, for one this node does not have yet
 * @property {Promise<TestResult> | null} testing - The account test, which runs
 * the CLI in the account's home
 * @property {Promise<void> | null} saving - The account being stored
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
 * @property {boolean} closing - Whether it ended and still cleans up
 * @property {string} command - Resolved executable
 * @property {Promise<void> | null} stopping - Outstanding terminal cleanup
 * @property {LoginTerminal | null} terminal - The CLI, while it runs
 * @property {NodeJS.Timeout | null} timer - The poll timer
 */

/**
 * @typedef {object} Manager
 * @property {LoginSessionsDeps} deps - The dependencies
 * @property {Map<string, LoginSession>} sessions - Sessions by id
 * @property {number} retainMs - How long a finished one stays readable
 */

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
  !isFinal(session) || session.starting || session.closing;

/**
 * The sign-in that holds an account, if any.
 *
 * @param {Manager} manager - The sign-ins
 * @param {string} accountId - The account
 * @returns {LoginSession | undefined} The session, which may have ended and
 * still stop its CLI
 */
const holderOf = ({ sessions }, accountId) =>
  [...sessions.values()].find(
    item => item.account.id === accountId && occupies(item)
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
  const previous = holderOf(manager, account.id);
  const runs = previous && !isFinal(previous) && !previous.starting;

  if (runs && previous.owner.key === owner.key) {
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
const assertRoom = (manager, { id }) => {
  const active = [...manager.sessions.values()].filter(occupies);
  const own = holderOf(manager, id);

  if (own) {
    const running = !isFinal(own);
    const how = running
      ? `already running: cancel it with \`vespiary accounts login ${id} --cancel\` or from the dashboard`
      : 'still being stopped: try again in a moment';
    throw conflict(`a sign-in for ${id} is ${how}`, { running });
  }

  if (active.length >= LOGIN_MAX_ACTIVE) {
    throw conflict('too many sign-ins are running on this node');
  }
};

/**
 * A sign-in whose CLI is about to start.
 *
 * @param {Manager & { timeoutMs: number }} manager - The sign-ins
 * @param {Account} account - The account
 * @param {LoginFlow} flow - The flow it runs
 * @param {LoginStartOptions} options - Its id, who starts it and what stores
 * a new account
 * @returns {LoginSession} The session
 */
const newSession = ({ deps, timeoutMs }, account, flow, options) => {
  const now = deps.clock.now();

  return {
    id: options.id ?? `login_${randomToken(16)}`,
    account,
    adapter: getProvider(account.provider),
    flow,
    owner: options.owner,
    first: options.first ?? null,
    testing: null,
    saving: null,
    state: 'starting',
    url: null,
    userCode: null,
    detail: null,
    startedAt: now,
    expiresAt: now + timeoutMs,
    succeededAt: null,
    token: null,
    codeSent: false,
    busy: false,
    starting: true,
    closing: false,
    command: '',
    stopping: null,
    terminal: null,
    timer: null,
  };
};

/**
 * Starts signing an account in.
 *
 * @param {Manager & { pollMs: number, timeoutMs: number }} manager - The
 * sign-ins and their timings
 * @param {Account} account - The account
 * @param {LoginStartOptions} options - The method, who starts it and, for a
 * sign-in its primary asked for, its id
 * @returns {Promise<LoginSessionView>} The new session
 */
const start = async (manager, account, options) => {
  const { method, owner, first } = options;
  const { deps } = manager;
  const flow = pickFlow(account, method);
  await replaceOwn(manager, account, owner);
  assertRoom(manager, account);
  const session = newSession(manager, account, flow, options);
  // Taken before the first await, so a concurrent start meets a conflict.
  manager.sessions.set(session.id, session);
  /** @type {LoginTerminal} */
  let terminal;

  try {
    await first?.prepare();
    const started = await startCli(deps, account, flow);
    terminal = started.terminal;
    session.command = started.command;
  } catch (error) {
    await first?.discard();
    manager.sessions.delete(session.id);
    throw error;
  }

  if (isFinal(session)) {
    session.terminal = terminal;
    await release(session).catch(() => {});
    await first?.discard();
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
 * holds(accountId: string): boolean;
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
     * @param {LoginStartOptions} options - The method and who starts it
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
     * Whether a sign-in of an account runs, or still stops: its CLI may write
     * in the account's home.
     *
     * @param {string} accountId - The account
     * @returns {boolean} True while one does
     */
    holds: accountId => holderOf(manager, accountId) !== undefined,

    /**
     * Cancels the running sign-in of an account, whoever started it: the way
     * out when the one following it is gone (another admin's CLI, a closed
     * tab). One that was cancelled and still stops gets the same answer. It
     * carries no link or code, since a finished session shows none.
     *
     * @param {string} accountId - The account
     * @returns {Promise<LoginSessionView>} The cancelled session
     */
    async cancelAccount(accountId) {
      const session = holderOf(manager, accountId);

      if (!session || (isFinal(session) && session.state !== 'cancelled')) {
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
