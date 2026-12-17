import { mkdir } from 'node:fs/promises';

import { conflict, invalid, notFound, unavailable } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { minimalEnv } from '#core/process.mjs';

import { accountHome } from './accounts.mjs';
import {
  ACCOUNT_HOME_MODE,
  LOGIN_MAX_ACTIVE,
  LOGIN_POLL_MS,
  LOGIN_RETAIN_MS,
  LOGIN_TIMEOUT_MS,
} from './constants.mjs';
import { readLoginOutput } from './login-output.mjs';
import { getProvider } from './registry.mjs';

/** @import { Logger } from 'pino' */
/** @import { Clock } from '#core/types.d.ts' */
/** @import { Account, Services } from '#services/types.d.ts' */
/**
 * @import {
 *   LoginFlow,
 *   LoginOutput,
 *   LoginOwner,
 *   LoginSessionView,
 *   LoginState,
 *   LoginTerminal,
 *   LoginTerminalFactory,
 *   ProviderAdapter,
 *   ProviderSettings,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} LoginSessionsDeps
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
 * The session as its owner reads it. The link and code show only while the
 * sign-in waits for them; the token never shows.
 *
 * @param {LoginSession} session - The session
 * @returns {LoginSessionView} The view
 */
const viewOf = session => {
  const waiting =
    session.state === 'waiting_for_user' ||
    session.state === 'waiting_for_code';

  return {
    id: session.id,
    accountId: session.account.id,
    provider: session.account.provider,
    method: session.flow.method,
    kind: session.flow.kind,
    state: session.state,
    url: waiting ? session.url : null,
    userCode: waiting ? session.userCode : null,
    startedAt: session.startedAt,
    expiresAt: session.expiresAt,
    detail: session.detail,
  };
};

/**
 * The guided sign-ins an account can use: its provider's flows for its kind.
 *
 * @param {Account} account - The account
 * @returns {LoginFlow[]} The flows, the default first
 */
export const loginFlowsFor = account => {
  const adapter = getProvider(account.provider);

  return (adapter.login?.flows ?? []).filter(
    flow => flow.authKind === account.authKind
  );
};

/**
 * The flow a sign-in runs: the one asked for, or the account's default.
 *
 * @param {Account} account - The account
 * @param {string | undefined} method - The method asked for
 * @returns {LoginFlow} The flow
 */
const pickFlow = (account, method) => {
  const adapter = getProvider(account.provider);
  const flows = loginFlowsFor(account);

  if (flows.length === 0) {
    if (account.authKind === 'api_key') {
      throw invalid(
        `account ${account.id} uses an API key: replace the key instead`
      );
    }

    throw invalid(
      adapter.login?.unguided ??
        `${adapter.label} has no guided sign-in for ${account.authKind} accounts`
    );
  }

  const flow = method ? flows.find(item => item.method === method) : flows[0];

  if (!flow) {
    throw invalid(
      `unknown sign-in method ${JSON.stringify(method)}: use ${flows.map(item => item.method).join(', ')}`
    );
  }

  return flow;
};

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
 * @returns {Promise<void>}
 */
const release = async session => {
  if (session.timer) {
    clearInterval(session.timer);
    session.timer = null;
  }

  const { terminal } = session;
  session.terminal = null;

  if (terminal) {
    await terminal.stop().catch(() => {});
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
    return;
  }

  session.state = state;
  session.detail = detail;
  session.url = null;
  session.userCode = null;
  session.token = null;
  await release(session);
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
  await release(session);

  try {
    if (session.flow.kind === 'token') {
      if (!token) {
        await finish(manager, session, 'failed', 'the CLI printed no token');

        return;
      }

      await accounts.update(session.account.id, { secret: token });
    }

    const result = await accounts.test(session.account.id);
    manager.deps.onFinished?.(session.account.provider);
    const detail =
      result.detail ?? (result.ok ? 'signed in' : 'the account test failed');
    await finish(manager, session, result.ok ? 'done' : 'failed', detail);
  } catch (error) {
    const reason = /** @type {Error} */ (error).message;
    await finish(
      manager,
      session,
      'failed',
      `could not check the sign-in: ${reason}`
    );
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
 * Moves a waiting session on with what the CLI showed.
 *
 * @param {LoginSession} session - The session
 * @param {LoginOutput} output - What it showed
 * @returns {void}
 */
const advance = (session, output) => {
  session.url = output.url ?? session.url;
  session.userCode = output.userCode ?? session.userCode;

  if (session.codeSent || !session.url) {
    return;
  }

  if (session.flow.kind !== 'device') {
    session.state = 'waiting_for_code';
  } else if (session.userCode) {
    session.state = 'waiting_for_user';
  }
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
  const output = readLoginOutput(session.flow, raw);

  if (output.failure) {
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
 * The environment of a sign-in's CLI: the non-secret basics and the
 * account's home, nothing of the daemon's own credentials.
 *
 * @param {LoginSessionsDeps} deps - The daemon's environment
 * @param {ProviderAdapter} adapter - The provider
 * @param {string} home - The account's home
 * @returns {Record<string, string>} The environment
 */
const loginEnv = (deps, adapter, home) => ({
  LANG: 'C.UTF-8',
  ...minimalEnv(deps.env ?? process.env),
  TERM: 'xterm-256color',
  ...adapter.credentialEnvFor('cli_login', null, home),
});

/**
 * Refuses a second sign-in of an account, and more than a node should run.
 *
 * @param {Manager} manager - The sign-ins
 * @param {Account} account - The account to sign in
 * @returns {void}
 */
const assertRoom = ({ sessions }, account) => {
  const active = [...sessions.values()].filter(item => !isFinal(item));

  if (active.some(item => item.account.id === account.id)) {
    throw conflict(
      `a sign-in for ${account.id} is already running: cancel it first`
    );
  }

  if (active.length >= LOGIN_MAX_ACTIVE) {
    throw conflict('too many sign-ins are running on this node');
  }
};

/**
 * Starts a flow's CLI in the account's home.
 *
 * @param {LoginSessionsDeps} deps - Settings and the terminal factory
 * @param {Account} account - The account
 * @param {LoginFlow} flow - The flow
 * @returns {Promise<LoginTerminal>} The running CLI
 */
const startCli = async (deps, account, flow) => {
  const adapter = getProvider(account.provider);
  const providers = await deps.providers();
  const settings = /** @type {{ command?: string }} */ (
    providers[adapter.id] ?? {}
  );
  const home = accountHome(deps.home, account.id);
  await mkdir(home, { recursive: true, mode: ACCOUNT_HOME_MODE });

  try {
    const terminal = await deps.terminals({
      name: `vespiary-login-${account.id}`,
      command: settings.command ?? adapter.id,
      args: flow.args,
      env: loginEnv(deps, adapter, home),
      cwd: home,
      tty: flow.tty,
    });

    return terminal;
  } catch (error) {
    const reason = /** @type {Error} */ (error).message;
    throw unavailable(
      `cannot start the ${adapter.label} sign-in: ${reason}`,
      error
    );
  }
};

/**
 * Starts signing an account in.
 *
 * @param {Manager & { pollMs: number, timeoutMs: number }} manager - The
 * sign-ins and their timings
 * @param {Account} account - The account
 * @param {{ method?: string, owner: LoginOwner }} options - The method and who
 * starts it
 * @returns {Promise<LoginSessionView>} The new session
 */
const start = async (manager, account, { method, owner }) => {
  const { deps } = manager;
  const flow = pickFlow(account, method);
  assertRoom(manager, account);
  const terminal = await startCli(deps, account, flow);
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
    terminal,
    timer: null,
  };
  manager.sessions.set(session.id, session);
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
 * @returns The sign-in operations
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
     * @param {{ method?: string, owner: LoginOwner }} options - The method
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
