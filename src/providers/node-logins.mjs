import { hash } from 'node:crypto';

import { nodeByRef } from '#cluster/node-ref.mjs';
import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import {
  conflict,
  hasErrorCode,
  invalid,
  notFound,
  unavailable,
} from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { shellQuote } from '#core/shell.mjs';

import { LOGIN_RETAIN_MS, LOGIN_TIMEOUT_MS } from './constants.mjs';
import { pickFlow } from './login-cli.mjs';
import {
  FINAL_STATES,
  isWaiting,
  objection,
  safeText,
} from './login-output.mjs';
import { acceptedTerms } from './node-accounts.mjs';
import { ask, stopQuietly } from './node-login-calls.mjs';

/** @import { SignInLink } from '#core/qr.mjs' */
/** @import { Account, NodeInfo } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { LoginSessions } from './login-sessions.mjs' */
/** @import { LoginAnswer, StartCall } from './primary-logins.mjs' */
/** @import { LoginFlow, LoginOwner, LoginSessionView } from './types.d.ts' */

/**
 * @typedef {LoginSessionView & { node: { id: string, name: string } }} NodeLoginView
 */

/**
 * @typedef {object} NodeLogin
 * @property {LoginFlow} flow - The flow the node runs, as this primary knows it
 * @property {LoginOwner} owner - Who started it
 * @property {NodeLoginView} view - Its last checked state
 */

/**
 * @typedef {object} Manager
 * @property {ModuleContext} ctx - The primary's module context
 * @property {Map<string, NodeLogin>} sessions - Sign-ins on nodes, by id
 */

/**
 * Whether a sign-in ended, after which the node is not asked again.
 *
 * @param {NodeLogin} session - The sign-in
 * @returns {boolean} True once it is done, failed, expired or cancelled
 */
const ended = ({ view }) => FINAL_STATES.has(view.state);

/**
 * Records an audit row as the one who started the sign-in, without its link
 * or code.
 *
 * @param {ModuleContext} ctx - The primary's module context
 * @param {NodeLogin} session - The sign-in
 * @param {string} action - The audit action
 * @returns {Promise<void>}
 */
const auditAs = async (ctx, { owner, view }, action) => {
  await ctx.services.audit.record({
    actor: owner.actor,
    actorPersonId: owner.personId,
    tokenId: owner.tokenId,
    via: owner.via,
    action,
    target: view.accountId,
    data: { method: view.method, state: view.state, node: view.node.id },
  });
};

/**
 * Takes over what a node answered, once it is checked. A refused answer ends
 * the sign-in, here and on the node.
 *
 * @param {Manager} manager - The sign-ins on nodes
 * @param {NodeLogin} session - The sign-in
 * @param {LoginAnswer} answer - What the node answered
 * @returns {Promise<NodeLoginView>} The sign-in now
 */
const observe = async ({ ctx }, session, answer) => {
  // An answer that was on its way when the sign-in ended changes nothing.
  if (ended(session)) {
    return session.view;
  }

  const { flow, view } = session;
  const refused = objection(flow, answer);

  if (refused) {
    void stopQuietly(ctx, view.node, view.id);
  }

  const { state, url, userCode, detail } = refused
    ? {
        state: /** @type {const} */ ('failed'),
        url: null,
        userCode: null,
        detail: `${view.node.name} ${refused}: the sign-in was stopped`,
      }
    : answer;
  const waiting = isWaiting(state);
  session.view = {
    ...view,
    state,
    url: waiting && url !== null ? new URL(url).href : null,
    userCode: waiting ? userCode : null,
    detail: detail === null ? null : safeText(detail),
  };

  if (ended(session)) {
    const action =
      state === 'done' ? 'account.login.finish' : 'account.login.fail';
    await auditAs(ctx, session, action);
  }

  return session.view;
};

/**
 * Ends a sign-in without the node.
 *
 * @param {Manager} manager - The sign-ins on nodes
 * @param {NodeLogin} session - The sign-in
 * @param {'failed' | 'expired' | 'cancelled'} state - How it ended
 * @param {string} detail - Why, for people
 * @returns {Promise<NodeLoginView>} The sign-in now
 */
const end = (manager, session, state, detail) =>
  observe(manager, session, { state, url: null, userCode: null, detail });

/**
 * What the primary may sign in on a node: a CLI login in use here, whose
 * terms an owner accepted. Any other kind would send its secret to the node.
 *
 * @param {ModuleContext} ctx - The primary's module context
 * @param {Account} account - The account
 * @returns {Promise<StartCall['terms']>} The acceptance, which counts for the
 * same account on every node
 */
const acceptanceOf = async (ctx, account) => {
  if (account.authKind !== 'cli_login') {
    const credential =
      account.authKind === 'api_key' ? 'an API key' : 'a token';
    throw invalid(
      `account ${account.id} uses ${credential}, which stays on this node: only a CLI login can be signed in on another`
    );
  }

  if (!account.enabled) {
    throw conflict(
      `account ${account.provider}/${account.label} is disabled: enable it before signing it in on a node`
    );
  }

  const terms = await acceptedTerms(ctx.services, account);

  if (!terms) {
    throw conflict('Review the account terms in the dashboard');
  }

  return terms;
};

/**
 * A sign-in the node is about to be asked for. The primary keeps its own
 * times and end, whatever the node's clock says.
 *
 * @param {NodeInfo} node - The node
 * @param {Account} account - The account
 * @param {LoginFlow} flow - The flow
 * @param {number} now - The time
 * @returns {NodeLoginView} Its view
 */
const firstView = (node, account, flow, now) => ({
  id: `login_${randomToken(16)}`,
  accountId: account.id,
  provider: account.provider,
  method: flow.method,
  kind: flow.kind,
  state: 'starting',
  url: null,
  userCode: null,
  startedAt: now,
  expiresAt: now + LOGIN_TIMEOUT_MS,
  detail: null,
  node: { id: node.id, name: node.name },
});

/**
 * Starts signing an account in on a node.
 *
 * @param {Manager} manager - The sign-ins on nodes
 * @param {NodeInfo} node - The node
 * @param {Account} account - The account
 * @param {{ method?: string, owner: LoginOwner }} options - The method and who
 * starts it
 * @returns {Promise<NodeLoginView>} The new sign-in
 */
const startOn = async (manager, node, account, { method, owner }) => {
  const { ctx, sessions } = manager;
  const terms = await acceptanceOf(ctx, account);
  const flow = pickFlow(account, method);

  if (!getTunnelHub(ctx)?.connected(node.id)) {
    throw unavailable(
      `${node.name} cannot be reached from here: it has no tunnel to this node`
    );
  }

  const { id: accountId, provider, label, weight } = account;
  const view = firstView(node, account, flow, ctx.clock.now());
  const { id } = view;
  let answer;

  try {
    answer = await ask(ctx, node, {
      action: 'start',
      primary: ctx.secrets.primaryId,
      session: id,
      owner: hash('sha256', owner.key),
      method: flow.method,
      account: {
        id: accountId,
        provider: /** @type {StartCall['account']['provider']} */ (provider),
        label,
        weight,
      },
      terms,
    });
  } catch (error) {
    // Only its answer may be lost, and nobody else knows the id.
    void stopQuietly(ctx, node, id);

    if (/** @type {any} */ (error).details?.running === true) {
      throw conflict(
        `a sign-in for ${provider}/${label} on ${node.name} is already running: cancel it with \`vespiary accounts login ${accountId} --node ${shellQuote(node.name)} --cancel\``
      );
    }

    throw error;
  }

  /** @type {NodeLogin} */
  const session = { flow, owner, view };
  sessions.set(id, session);
  setTimeout(
    () => sessions.delete(id),
    LOGIN_TIMEOUT_MS + LOGIN_RETAIN_MS
  ).unref();
  watch(manager, session);
  await auditAs(ctx, session, 'account.login.start');

  return observe(manager, session, answer);
};

/**
 * Reads a sign-in now and then until it ended, so the audit log says how even
 * when nobody follows it any more. Often enough to meet an ended one while its
 * node still knows it.
 *
 * @param {Manager} manager - The sign-ins on nodes
 * @param {NodeLogin} session - The sign-in
 * @returns {void}
 */
const watch = (manager, session) => {
  const timer = setInterval(async () => {
    try {
      await refresh(manager, session);
    } catch (error) {
      manager.ctx.log.debug({ err: error }, 'could not read a sign-in');
    }

    if (ended(session)) {
      clearInterval(timer);
    }
  }, LOGIN_RETAIN_MS / 2);
  timer.unref();
};

/**
 * Reads a sign-in on a node. While the node cannot be asked, its CLI goes on
 * waiting for the person, so they still see the link they need. Once its time
 * is up it ends, unless the node just finished it.
 *
 * @param {Manager} manager - The sign-ins on nodes
 * @param {NodeLogin} session - The sign-in
 * @returns {Promise<NodeLoginView>} The sign-in now
 */
const refresh = async (manager, session) => {
  const { ctx } = manager;
  const { id, node, expiresAt } = session.view;

  if (ended(session)) {
    return session.view;
  }

  const late = ctx.clock.now() >= expiresAt;

  try {
    const answer = await ask(ctx, node, {
      action: late ? 'cancel' : 'read',
      session: id,
    });

    if (late && !['done', 'failed'].includes(answer.state)) {
      return await end(manager, session, 'expired', 'the sign-in timed out');
    }

    return await observe(manager, session, answer);
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return end(
        manager,
        session,
        'failed',
        `${node.name} no longer knows this sign-in, perhaps since it restarted: start again`
      );
    }

    if (late) {
      const detail = `${node.name} could not be asked before the sign-in timed out`;

      return end(manager, session, 'expired', detail);
    }

    if (!hasErrorCode(error, 'E_UNAVAILABLE')) {
      throw error;
    }

    return session.view;
  }
};

/**
 * Sends a pasted code to the node, only if it looks like one: nothing else a
 * person pastes by mistake leaves this node.
 *
 * @param {Manager} manager - The sign-ins on nodes
 * @param {NodeLogin} session - The sign-in
 * @param {string} code - The code
 * @returns {Promise<NodeLoginView>} The sign-in now
 */
const paste = async (manager, session, code) => {
  const { id, node } = session.view;

  if (ended(session)) {
    throw conflict(`sign-in ${id} is not waiting for a code`);
  }

  if (!session.flow.pasteCode?.test(code)) {
    throw invalid('that does not look like the code the sign-in page shows');
  }

  const answer = await ask(manager.ctx, node, {
    action: 'code',
    session: id,
    codeId: randomToken(16),
    code,
  });

  return observe(manager, session, answer);
};

/**
 * Cancels a sign-in on its node.
 *
 * @param {Manager} manager - The sign-ins on nodes
 * @param {NodeLogin} session - The sign-in
 * @returns {Promise<NodeLoginView>} The sign-in now
 */
const cancel = async (manager, session) => {
  const { id, node } = session.view;

  if (ended(session)) {
    return session.view;
  }

  try {
    const answer = await ask(manager.ctx, node, {
      action: 'cancel',
      session: id,
    });

    return await observe(manager, session, answer);
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }

    return end(manager, session, 'cancelled', 'cancelled');
  }
};

/**
 * Cancels whichever sign-in of an account runs on a node. The answer carries
 * no link or code, since the caller need not be the one who started it.
 *
 * @param {Manager} manager - The sign-ins on nodes
 * @param {NodeInfo} node - The node
 * @param {string} accountId - The account
 * @returns {Promise<Record<string, unknown>>} How it ended
 */
const cancelOn = async (manager, node, accountId) => {
  const { ctx } = manager;
  const answer = await ask(ctx, node, {
    action: 'cancel',
    accountId,
    primary: ctx.secrets.primaryId,
  });
  const session = [...manager.sessions.values()].find(
    item =>
      !ended(item) &&
      item.view.node.id === node.id &&
      item.view.accountId === accountId
  );

  if (session) {
    await observe(manager, session, answer);
  }

  return {
    accountId,
    node: { id: node.id, name: node.name },
    state: answer.state,
    url: null,
    userCode: null,
  };
};

/**
 * The other node a caller names, or null for this one. Members share the
 * accounts but hold no tunnels to each other.
 *
 * @param {ModuleContext} ctx - The primary's module context
 * @param {string | undefined} ref - The node's id or name
 * @returns {Promise<NodeInfo | null>} The satellite, or null
 */
const satelliteOf = async (ctx, ref) => {
  if (ref === undefined) {
    return null;
  }

  const node = await nodeByRef(ctx, ref);

  if (node.id === ctx.nodeId) {
    return null;
  }

  if (node.role !== 'satellite') {
    throw conflict(
      `${node.name} is a member of the cluster: sign in from its own dashboard, or with --url`
    );
  }

  return node;
};

/**
 * The sign-ins a caller of this daemon can use: its own, and those of its
 * accounts on its satellites, each under the same rules.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {LoginSessions} logins - The sign-ins on this node
 * @returns {{ start(account: Account, options: { method?: string; owner: LoginOwner; node?: string; }): Promise<LoginSessionView | NodeLoginView>; get(id: string, owner: LoginOwner): Promise<LoginSessionView | NodeLoginView>; link(id: string, owner: LoginOwner): SignInLink; submitCode(id: string, owner: LoginOwner, code: string): Promise<LoginSessionView | NodeLoginView>; cancel(id: string, owner: LoginOwner): Promise<LoginSessionView | NodeLoginView>; cancelAccount(accountId: string, ref?: string): Promise<LoginSessionView | Record<string, unknown>>; }} The sign-in operations for this caller.
 */
export const createNodeLogins = (ctx, logins) => {
  /** @type {Manager} */
  const manager = { ctx, sessions: new Map() };

  /**
   * The sign-in of an id on another node, if its owner asks.
   *
   * @param {string} id - The sign-in
   * @param {LoginOwner} owner - Who asks
   * @returns {NodeLogin | undefined} The sign-in, undefined for one of this
   * node's own
   */
  const remote = (id, owner) => {
    const session = manager.sessions.get(id);

    if (session && session.owner.key !== owner.key) {
      throw notFound(`no sign-in ${id}`);
    }

    return session;
  };

  return {
    /**
     * Starts signing an account in, here or on a satellite.
     *
     * @param {Account} account - The account
     * @param {{ method?: string, owner: LoginOwner, node?: string }} options
     * - The method, who starts it and the node
     * @returns {Promise<LoginSessionView | NodeLoginView>} The new sign-in
     */
    async start(account, { node: ref, ...options }) {
      const node = await satelliteOf(ctx, ref);

      return node
        ? startOn(manager, node, account, options)
        : logins.start(account, options);
    },

    /**
     * A sign-in, as its owner reads it.
     *
     * @param {string} id - The sign-in
     * @param {LoginOwner} owner - Who asks
     * @returns {Promise<LoginSessionView | NodeLoginView>} The sign-in
     */
    async get(id, owner) {
      const session = remote(id, owner);

      return session ? refresh(manager, session) : logins.get(id, owner);
    },

    /**
     * The link a sign-in shows its owner now, for its QR code.
     *
     * @param {string} id - The sign-in
     * @param {LoginOwner} owner - Who asks
     * @returns {SignInLink} The link and the hosts it must be on
     */
    link(id, owner) {
      const session = remote(id, owner);

      if (!session) {
        return logins.link(id, owner);
      }

      const { url } = session.view;

      if (!url) {
        throw conflict(`sign-in ${id} shows no link now`);
      }

      const { urlHosts: hosts, exactHost: exact } = session.flow;

      return { url, hosts, exact };
    },

    /**
     * Types the code the sign-in page showed into the CLI.
     *
     * @param {string} id - The sign-in
     * @param {LoginOwner} owner - Who asks
     * @param {string} code - The code
     * @returns {Promise<LoginSessionView | NodeLoginView>} The sign-in
     */
    async submitCode(id, owner, code) {
      const session = remote(id, owner);

      return session
        ? paste(manager, session, code)
        : logins.submitCode(id, owner, code);
    },

    /**
     * Cancels a sign-in and stops its CLI.
     *
     * @param {string} id - The sign-in
     * @param {LoginOwner} owner - Who asks
     * @returns {Promise<LoginSessionView | NodeLoginView>} The sign-in
     */
    async cancel(id, owner) {
      const session = remote(id, owner);

      return session ? cancel(manager, session) : logins.cancel(id, owner);
    },

    /**
     * Cancels the running sign-in of an account, whoever started it.
     *
     * @param {string} accountId - The account
     * @param {string} [ref] - The node it runs on, this one by default
     * @returns {Promise<LoginSessionView | Record<string, unknown>>} The
     * cancelled sign-in
     */
    async cancelAccount(accountId, ref) {
      const node = await satelliteOf(ctx, ref);

      return node
        ? cancelOn(manager, node, accountId)
        : logins.cancelAccount(accountId);
    },
  };
};

/** @typedef {ReturnType<typeof createNodeLogins>} NodeLogins */
