import { conflict, invalid, notFound } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { scrubText } from '#services/logs/redaction.mjs';

import { checkCliLogin, openCliLogin, releaseCli } from './cli-sessions.mjs';
import {
  CLI_LOGIN_POLL_MS,
  CLI_LOGIN_TIMEOUT_MS,
  DEFAULT_SCOPES,
  DEVICE_DEFAULT_INTERVAL_SEC,
  DEVICE_RETAIN_MS,
  LINK_SIGN_IN_TIMEOUT_MS,
} from './constants.mjs';
import {
  accountNamed,
  assertOauthLabel,
  lastingFailure,
  verificationLink,
  storeToken,
} from './device-accounts.mjs';
import { claimStart } from './device-limit.mjs';
import { endpoints, webBase } from './hosts.mjs';
import { expectOk, hostRequest } from './http.mjs';
import { servicesOf } from './personal.mjs';

/** @import { Selection } from '#src/githosts/types.d.ts' */
/** @import { Logger } from 'pino' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { SignInLink } from '#core/qr.mjs' */
/** @import { recordTerms } from '#integrations/terms.mjs' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { CliRun } from './cli-login.mjs' */
/** @import { DeviceSessionView, GitAccountRecord, HostDeps } from './types.d.ts' */

/**
 * @typedef {object} DeviceStart
 * @property {string} label - The account to create (or sign in again)
 * @property {string} host - The host
 * @property {'github' | 'gitlab'} hostType - Its type
 * @property {'oauth' | 'cli'} [method] - Vespiary's own device flow with
 * an app's client id (the default), or gh or glab's
 * @property {string | null} [apiUrl] - Its API, when not the default
 * @property {string | null} [clientId] - The OAuth or GitHub App client id
 * @property {string | null} [clientSecret] - Kept to refresh expiring tokens
 * @property {string | null} [scope] - The scopes to ask for
 * @property {boolean} [emails] - Whether gh asks for the user's addresses too
 * @property {{baseUrl:string,selection:Selection}} [connection] - Managed permissions
 * @property {GitAccountRecord} [replacement] - Connection snapshot to replace
 * @property {boolean} [isDefault] - Make it the host's default
 * @property {boolean} [link] - Only link the person to the account that signs
 * in, and keep no credential
 */

/**
 * @typedef {{key:string, actor:string, personId?:string, given?:number|null, holds?:() => Promise<boolean>, receipt?:Parameters<typeof recordTerms>[1]}} DeviceOwner - With
 * `personId`, the account becomes that person's instead of Vespiary's, unless
 * somebody else gave them a passkey since `given`
 */

/**
 * @typedef {object} DeviceSession
 * @property {string} id - Unguessable
 * @property {DeviceOwner} owner - Who started it; only they may read it
 * @property {DeviceStart} input - What to create
 * @property {DeviceSessionView['state']} state - Where it is
 * @property {string} deviceCode - Polled with
 * @property {string} userCode - Shown to the person
 * @property {string} verificationUri - Where they enter it
 * @property {number} intervalMs - How often to poll
 * @property {number} expiresAt - When the code expires
 * @property {string | null} accountId - The account or link, once signed in
 * @property {string} [login] - The login a link was made for
 * @property {string | null} detail - Why it failed
 * @property {Promise<void>} [pending] - The shared poll
 * @property {boolean} [saving] - Persistence has won the race with cancellation
 * @property {NodeJS.Timeout | null} timer - The next poll
 * @property {CliRun | null} cli - gh or glab, while it runs
 */

/**
 * @typedef {object} Manager
 * @property {Map<string, DeviceSession>} sessions - Sessions by id
 * @property {Set<DeviceOwner>} starting - Whose sign-in has no code yet
 * @property {Pick<Services, 'git' | 'audit' | 'secrets' | 'kv' | 'terms'>} services - Where
 * accounts and their secrets go
 * @property {HostDeps} host - fetch and the clock
 * @property {Pick<Logger, 'warn'>} log - Where poll failures go
 * @property {number} [cliCodeWaitMs] - How long gh or glab may take to show
 * its code
 */

/**
 * The session as its owner reads it: never the device code or the token.
 *
 * @param {DeviceSession} session - The session
 * @returns {DeviceSessionView} The view
 */
const viewOf = session => ({
  id: session.id,
  host: session.input.host,
  method: session.input.method ?? 'oauth',
  state: session.state,
  userCode: session.state === 'waiting' ? session.userCode : null,
  verificationUri: session.state === 'waiting' ? session.verificationUri : null,
  expiresAt: session.expiresAt,
  accountId: session.accountId,
  ...(session.login && { login: session.login }),
  detail: session.detail,
});

/**
 * Ends a session and forgets it after a while.
 *
 * @param {Manager} manager - The sessions
 * @param {DeviceSession} session - The session
 * @param {{ state: DeviceSessionView['state'], detail: string | null }} end
 * - Its final state and why
 * @returns {void}
 */
const finish = (manager, session, { state, detail }) => {
  if (session.timer) {
    clearTimeout(session.timer);
  }

  session.state = state;
  session.detail = detail;
  if (session.cli) {
    void releaseCli(manager.log, session.cli, { keep: state === 'done' });
    session.cli = null;
  }

  session.timer = setTimeout(
    () => manager.sessions.delete(session.id),
    DEVICE_RETAIN_MS
  );
  session.timer.unref();
};

/**
 * Checks session ownership and expiry both before polling and after lookups.
 *
 * @param {Manager} manager - The sessions
 * @param {DeviceSession} session - The original session
 * @returns {boolean} Whether the sign-in still waits
 */
const stillWaiting = (manager, session) => {
  if (
    manager.sessions.get(session.id) !== session ||
    session.state !== 'waiting'
  ) {
    return false;
  }
  if (manager.host.now() >= session.expiresAt) {
    finish(manager, session, {
      state: 'expired',
      detail: 'the code expired before it was entered',
    });
    return false;
  }
  return true;
};

/**
 * Claims the write synchronously so cancellation can no longer win.
 *
 * @param {Manager} manager - The sessions
 * @param {DeviceSession} session - The original session
 * @returns {boolean} Whether this poll owns the write
 */
const claimWrite = (manager, session) => {
  if (session.saving) {
    return false;
  }
  session.saving = stillWaiting(manager, session);
  return session.saving;
};

/**
 * What a sign-in may read and write: the accounts of the person it is for, or
 * Vespiary's.
 *
 * @param {Manager} manager - The sessions and services
 * @param {DeviceOwner} owner - Who started it
 * @returns {Manager} The same with those accounts
 */
const accountsFor = (manager, { personId }) =>
  personId
    ? { ...manager, services: servicesOf(manager.services, personId) }
    : manager;

/**
 * Checks on a waiting gh or glab sign-in, and ends it once the CLI did.
 *
 * @param {Manager} manager - The sessions and services
 * @param {DeviceSession} session - The session
 * @param {CliRun} run - Its CLI
 * @returns {Promise<void>}
 */
const pollCli = async (manager, session, run) => {
  const { owner, input } = session;
  const outcome = await checkCliLogin(accountsFor(manager, owner), input, run, {
    owner,
    /**
     * Check before contacting the host.
     * @returns {boolean} True only while the device session is still waiting.
     */
    wanted: () => stillWaiting(manager, session),
    /**
     * Exclude cancellation once verification succeeds.
     * @returns {boolean}
     * True if this poll won the exclusive right to write the account.
     */
    claim: () => claimWrite(manager, session),
  });
  if (session.state !== 'waiting') {
    return;
  }

  if (outcome.state === 'done') {
    session.accountId = outcome.accountId;
    session.login = outcome.login;
    finish(manager, session, { state: 'done', detail: null });
  } else if (outcome.state === 'failed') {
    finish(manager, session, { state: 'failed', detail: outcome.detail });
  }
};

/**
 * Handles one answer of the token endpoint.
 *
 * @param {Manager} manager - The sessions and services
 * @param {DeviceSession} session - The session
 * @param {{ status: number, body: any }} response - The answer
 * @returns {Promise<void>}
 */
const handleAnswer = async (manager, session, { status, body }) => {
  if (typeof body.access_token === 'string') {
    const accountId = await storeToken(manager, session, body, () =>
      claimWrite(manager, session)
    );
    if (!accountId) {
      return;
    }
    session.accountId = accountId;
    finish(manager, session, { state: 'done', detail: null });
  } else if (body.error === 'slow_down') {
    session.intervalMs += 5000;
  } else if (body.error === 'expired_token') {
    finish(manager, session, {
      state: 'expired',
      detail: 'the code expired before it was entered',
    });
  } else if (body.error !== 'authorization_pending') {
    finish(manager, session, {
      state: 'failed',
      detail: scrubText(
        String(
          body.error_description ?? body.error ?? `HTTP ${status}`
        ).replaceAll(session.deviceCode, '[redacted]')
      ),
    });
  }
};

/**
 * Polls the token endpoint once and schedules the next poll.
 *
 * @param {Manager} manager - The sessions and host access
 * @param {DeviceSession} session - The session
 * @returns {Promise<void>}
 */
const poll = async (manager, session) => {
  if (session.pending) {
    return session.pending;
  }
  session.pending = pollOnce(manager, session);
  try {
    await session.pending;
  } finally {
    delete session.pending;
  }
};

/**
 * Shares one request and one account write across timer and manual polls.
 *
 * @param {Manager} manager - The sessions
 * @param {DeviceSession} session - The sign-in
 */
const pollOnce = async (manager, session) => {
  if (!stillWaiting(manager, session)) {
    return;
  }

  if (session.cli) {
    await pollCli(manager, session, session.cli);
    schedule(manager, session);

    return;
  }

  try {
    const response = await hostRequest(
      manager.host.fetch,
      endpoints(session.input).token,
      {
        method: 'POST',
        form: {
          client_id: session.input.clientId ?? '',
          device_code: session.deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        },
      }
    );
    if (!stillWaiting(manager, session)) {
      return;
    }
    await handleAnswer(manager, session, {
      status: response.status,
      body: response.body ?? {},
    });
  } catch (error) {
    session.saving = false;
    const detail = lastingFailure(session, error);
    if (detail) {
      finish(manager, session, { state: 'failed', detail });
      return;
    }
    manager.log.warn(
      { err: error, host: session.input.host },
      'device flow poll failed'
    );
  }

  schedule(manager, session);
};

/**
 * Schedules the next poll of a waiting session.
 *
 * @param {Manager} manager - The sessions
 * @param {DeviceSession} session - The session
 * @returns {void}
 */
const schedule = (manager, session) => {
  if (session.state !== 'waiting') {
    return;
  }

  const delay = session.intervalMs;
  session.timer = setTimeout(() => void poll(manager, session), delay).unref();
};

/**
 * Starts a device sign-in, Vespiary's own or gh or glab's.
 *
 * @param {Manager} manager - The sessions and host access
 * @param {string | DeviceOwner} owner - Who starts it
 * @param {DeviceStart} input - The host, method and account to create
 * @returns {Promise<DeviceSessionView>} The code to show
 */
const start = async (manager, owner, input) => {
  if (input.hostType !== 'github' && input.hostType !== 'gitlab') {
    throw invalid('the device flow works with GitHub and GitLab hosts');
  }

  const begin = input.method === 'cli' ? startCli : startOauth;
  const starter =
    typeof owner === 'string' ? { key: owner, actor: owner } : owner;
  claimStart(manager, starter, earlier =>
    finish(manager, earlier, {
      state: 'cancelled',
      detail: 'another sign-in was started',
    })
  );

  try {
    const session = await begin(manager, starter, input);

    return session;
  } finally {
    manager.starting.delete(starter);
  }
};

/**
 * Asks the host for a device code and starts polling for the token.
 *
 * @param {Manager} manager - The sessions and host access
 * @param {DeviceOwner} owner - Who starts it
 * @param {DeviceStart} input - The host, client id and account to create
 * @returns {Promise<DeviceSessionView>} The code to show
 */
const startOauth = async (manager, owner, input) => {
  if (!input.clientId) {
    throw invalid('the device flow needs the client id of an app');
  }

  const existing = await accountNamed(manager.services, input);
  assertOauthLabel(existing, input.label);
  if (
    existing &&
    (existing.connection || input.connection) &&
    !input.replacement
  ) {
    throw conflict('Use Edit permissions to sign in again to this account');
  }

  const response = await hostRequest(
    manager.host.fetch,
    endpoints(input).code,
    {
      method: 'POST',
      form: {
        client_id: input.clientId,
        scope: input.scope ?? DEFAULT_SCOPES[input.hostType],
      },
    }
  );
  expectOk(
    response,
    'start the device flow (is device flow enabled on the app?)'
  );
  const body = response.body ?? {};
  if (
    typeof body.device_code !== 'string' ||
    typeof body.user_code !== 'string'
  ) {
    throw invalid(`${input.host} returned no device code`);
  }

  const verificationUri = verificationLink(input, body);

  /** @type {DeviceSession} */
  const session = {
    id: randomToken(16),
    owner,
    input,
    state: 'waiting',
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUri,
    intervalMs: Number(body.interval ?? DEVICE_DEFAULT_INTERVAL_SEC) * 1000,
    expiresAt: manager.host.now() + Number(body.expires_in ?? 900) * 1000,
    accountId: null,
    detail: null,
    timer: null,
    cli: null,
  };
  manager.sessions.set(session.id, session);
  schedule(manager, session);

  return viewOf(session);
};

/**
 * Starts gh or glab's own device sign-in on this node, in a directory of
 * its own, and shows the code it prints.
 *
 * @param {Manager} manager - The sessions and host access
 * @param {DeviceOwner} owner - Who starts it
 * @param {DeviceStart} input - The host and account to create
 * @returns {Promise<DeviceSessionView>} The code to show
 */
const startCli = async (manager, owner, input) => {
  const shown = await openCliLogin(
    accountsFor(manager, owner),
    input,
    manager.cliCodeWaitMs
  );
  const now = manager.host.now();
  /** @type {DeviceSession} */
  const session = {
    id: randomToken(16),
    owner,
    input,
    state: 'waiting',
    deviceCode: '',
    userCode: shown.userCode,
    verificationUri: shown.url,
    intervalMs: CLI_LOGIN_POLL_MS,
    expiresAt:
      now + (input.link ? LINK_SIGN_IN_TIMEOUT_MS : CLI_LOGIN_TIMEOUT_MS),
    accountId: null,
    detail: null,
    timer: null,
    cli: shown.run,
  };
  manager.sessions.set(session.id, session);
  schedule(manager, session);

  return viewOf(session);
};

/**
 * A session its owner started.
 *
 * @param {Manager} manager - The sessions
 * @param {string} id - The session
 * @param {string} owner - Who asks
 * @returns {DeviceSession} The session
 */
const owned = (manager, id, owner) => {
  const session = manager.sessions.get(id);
  if (!session || session.owner.key !== owner) {
    throw notFound(`device sign-in ${id} not found`);
  }

  return session;
};

/**
 * The link a waiting session shows its owner, with the host it must be on,
 * for its QR code: the one the device code came from, port included, and no
 * subdomain of it. A host that gives the link with the code in it
 * (`verification_uri_complete`) gets that one.
 *
 * @param {Manager} manager - The sessions
 * @param {string} id - The session
 * @param {string} owner - Who asks
 * @returns {SignInLink} The link and host
 * @throws {VespiaryError} E_CONFLICT once it waits no more
 */
const link = (manager, id, owner) => {
  const session = owned(manager, id, owner);
  if (session.state !== 'waiting') {
    throw conflict(`device sign-in ${id} is ${session.state}`);
  }

  return {
    url: session.verificationUri,
    hosts: [new URL(webBase(session.input)).host],
    exact: true,
  };
};

/**
 * Polls the host once now, for clients that follow a sign-in.
 *
 * @param {Manager} manager - The sessions and host access
 * @param {string} id - The session
 * @param {string} owner - Who asks
 * @returns {Promise<DeviceSessionView>} The session after the poll
 */
const pollNow = async (manager, id, owner) => {
  const session = owned(manager, id, owner);
  if (session.timer && session.state === 'waiting') {
    clearTimeout(session.timer);
  }

  await poll(manager, session);

  return viewOf(session);
};

/**
 * Cancels a waiting session.
 *
 * @param {Manager} manager - The sessions
 * @param {string} id - The session
 * @param {string} owner - Who asks
 * @returns {DeviceSessionView} The session
 */
const cancel = (manager, id, owner) => {
  const session = owned(manager, id, owner);
  if (session.state === 'waiting' && session.saving) {
    throw conflict('sign-in is already being stored');
  }
  if (session.state === 'waiting') {
    finish(manager, session, { state: 'cancelled', detail: null });
  }

  return viewOf(session);
};

/**
 * Stops every timer, when the module stops.
 *
 * @param {Manager} manager - The sessions
 * @returns {void}
 */
const stop = manager => {
  for (const session of manager.sessions.values()) {
    if (session.timer) {
      clearTimeout(session.timer);
    }

    if (session.cli) {
      if (!session.saving) {
        session.state = 'cancelled';
      }
      void releaseCli(manager.log, session.cli, { keep: false });
      session.cli = null;
    }
  }

  manager.sessions.clear();
};

/**
 * Signs git accounts in with the OAuth device flow: Vespiary asks the host
 * for a code, the person enters it in a browser, and Vespiary polls for the
 * token and stores it as an `oauth` account. With `method: 'cli'`, gh or
 * glab runs the flow instead and the account reads its token from that
 * login. Sessions live in this process.
 *
 * @param {Omit<Manager, 'sessions' | 'starting'>} deps - Services, host access and the
 * logger
 * @returns {{ start: (owner: string | DeviceOwner, input: DeviceStart) => Promise<DeviceSessionView>; pollNow: (id: string, owner: string) => Promise<DeviceSessionView>; link: (id: string, owner: string) => SignInLink; cancel: (id: string, owner: string) => DeviceSessionView; stop: () => void; }}
 * Session operations and cleanup bound to one device-flow manager.
 */
export const createDeviceFlows = deps => {
  /** @type {Manager} */
  const manager = { ...deps, sessions: new Map(), starting: new Set() };

  return {
    start: start.bind(null, manager),
    pollNow: pollNow.bind(null, manager),
    link: link.bind(null, manager),
    cancel: cancel.bind(null, manager),
    stop: stop.bind(null, manager),
  };
};

/** @typedef {ReturnType<typeof createDeviceFlows>} DeviceFlows */
