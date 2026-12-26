import { rm } from 'node:fs/promises';

import { conflict, notFound, unavailable } from '#core/errors.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { shellQuote } from '#core/shell.mjs';
import { PRIMARY_ACCOUNTS } from '#services/constants.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { accountHome } from './accounts.mjs';
import { LOGIN_RETAIN_MS, LOGIN_TIMEOUT_MS } from './constants.mjs';
import { claimLabel, followAccount, recordTerms } from './primary-accounts.mjs';

/** @import { output } from 'zod' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { LOGIN_OP_PARAMS, LOGIN_OP_RESULTS } from './login-protocol.mjs' */
/** @import { LoginSessions } from './login-sessions.mjs' */
/** @import { AccountNote } from './primary-accounts.mjs' */
/** @import { FirstLogin, LoginOwner, LoginSessionView } from './types.d.ts' */

/** @typedef {output<(typeof LOGIN_OP_PARAMS)['account.login']>} LoginCall */
/** @typedef {Extract<LoginCall, { action: 'start' }>} StartCall */
/** @typedef {output<(typeof LOGIN_OP_RESULTS)['account.login']>} LoginAnswer */

/**
 * @typedef {object} PrimaryLogin
 * @property {LoginOwner} owner - The primary's caller, as this node knows them
 * @property {Promise<void>} begun - Settles once it started, or could not
 * @property {{ id: string, sent: Promise<unknown> } | null} code - The last
 * pasted code
 */

/**
 * @typedef {object} PrimaryLogins
 * @property {LoginSessions} logins - This node's sign-ins
 * @property {Map<string, PrimaryLogin>} started - Those its primary started
 */

/** @type {WeakMap<ModuleContext['config'], PrimaryLogins>} */
const nodes = new WeakMap();

/**
 * Makes this daemon's sign-ins reachable from outside the providers module,
 * so its primary can use them over the tunnel.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The daemon's configuration
 * @param {LoginSessions} logins - The sign-ins
 * @returns {void}
 */
export const registerLoginSessions = (ctx, logins) => {
  nodes.set(ctx.config, { logins, started: new Map() });
};

/**
 * Whether a sign-in of an account runs here, whose CLI may write its login.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The daemon's configuration
 * @param {string} id - The account
 * @returns {boolean} True while one does
 */
export const signingIn = ({ config }, id) =>
  nodes.get(config)?.logins.holds(id) === true;

/**
 * What the primary may read of a sign-in here.
 *
 * @param {LoginSessionView} view - The sign-in
 * @returns {LoginAnswer} The answer
 */
const answerOf = ({ state, url, userCode, detail }) => ({
  state,
  url,
  userCode,
  detail,
});

/**
 * An account the primary names, if this node has it. One that was added here,
 * or came from another primary, is not the primary's to use, even by its right
 * id: a node tells its primary the ids it can run.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @param {string} id - The account
 * @param {string | undefined} primary - The primary that names it
 * @returns {Promise<{ row: Account, note: AccountNote } | undefined>} The
 * account and its note, if any
 */
const primaryAccount = async (ctx, id, primary) => {
  const accounts = await ctx.services.accounts.list();
  const row = accounts.find(account => account.id === id);

  if (!row) {
    return undefined;
  }

  const note = await ctx.services.kv.get(PRIMARY_ACCOUNTS, id);

  if (note?.primary !== primary) {
    const home = accountHome(ctx.paths.home, id);

    throw conflict(
      `account ${id} on this node did not come from its primary: to replace it, run \`vespiary accounts rm ${id}\` and \`rm -r ${shellQuote(home)}\` there`
    );
  }

  return { row, note };
};

/**
 * An account's first sign-in here: its row, terms and note exist only once
 * the sign-in worked, and its folder goes with one that did not.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @param {StartCall} call - What the primary asked for
 * @param {Account} account - The account, not stored yet
 * @returns {FirstLogin} What the sign-in does at each point
 */
const firstLogin = (ctx, call, account) => {
  const { services } = ctx;
  const { id, provider, label, weight } = call.account;
  const { authKind } = account;
  const home = accountHome(ctx.paths.home, id);
  let ours = false;

  return {
    /** Refuses a folder that is already there. */
    async prepare() {
      const existing = await lstatOrNull(home);

      // A login copied from another machine signs every copy out on its next
      // refresh, so it is never adopted.
      if (existing) {
        throw conflict(
          `a login folder for this account is already there, copied from another machine or left from an earlier sign-in: remove it on that node with \`rm -r ${shellQuote(home)}\`, then start again`
        );
      }

      ours = true;
    },

    /**
     * @param {string} [stage] - Private home for a pending login
     * @returns {any} The result of the account test.
     */
    test: stage => services.accounts.testUnsaved(account, stage),

    /** Stores the account, as the primary knows it. */
    async save() {
      /** Row, terms and note together: none counts without the others. */
      const store = async () => {
        const now = ctx.clock.now();
        await services.accounts.create(
          { provider, label, authKind, weight },
          { id, verifiedAt: now }
        );
        await recordTerms(services, account, call.terms);
        /** @type {AccountNote} */
        const note = {
          at: now,
          primary: call.primary,
          off: false,
          problem: null,
        };
        await services.kv.set(PRIMARY_ACCOUNTS, id, note);
        await services.audit.record({
          actor: 'primary',
          via: 'tunnel',
          action: 'account.create',
          target: id,
          data: { provider, label, authKind },
        });
      };
      await services.kv.transaction(store);
    },

    /** Removes the folder, unless it was not this sign-in's. */
    async discard() {
      if (!ours) {
        return;
      }

      try {
        await rm(home, { recursive: true, force: true });
      } catch (error) {
        ctx.log.warn(
          { err: error, accountId: id },
          'could not remove the folder of a sign-in that did not finish'
        );
      }
    },
  };
};

/**
 * Starts the sign-in the primary asked for, on the account's row or, the
 * first time, without one.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @param {LoginSessions} logins - This node's sign-ins
 * @param {StartCall} call - What the primary asked for
 * @param {LoginOwner} owner - The primary's caller
 * @returns {Promise<void>}
 */
const begin = async (ctx, logins, call, owner) => {
  const { session: id, method, account: asked, primary, terms } = call;
  const { services } = ctx;
  const policy = TERMS[asked.provider];

  if (policy.version !== terms.version) {
    throw conflict(
      `this node asks for version ${policy.version} of the ${policy.name} terms and its primary accepted ${terms.version}: update the older of the two`
    );
  }

  const known = await primaryAccount(ctx, asked.id, primary);

  if (known) {
    // The primary signs in only what it has switched on, and the last
    // heartbeat may not have said so yet.
    await followAccount(services, known, { ...asked, enabled: true, terms });
    const row = await services.accounts.get(asked.id);

    if (!row.enabled) {
      throw conflict(
        `account ${row.provider}/${row.label} is disabled on this node: run \`vespiary accounts enable ${row.id}\` there first`
      );
    }

    await recordTerms(services, row, terms);
    await logins.start(row, { id, method, owner });

    return;
  }

  await claimLabel(services, asked, primary);

  /** @type {Account} */
  const account = {
    ...asked,
    authKind: 'cli_login',
    secret: { set: false },
    enabled: true,
    limits: {},
    createdAt: ctx.clock.now(),
    lastUsedAt: null,
    lastError: null,
    lastErrorClass: null,
    lastErrorAt: null,
    lastVerifiedAt: null,
    cooldownUntil: null,
  };
  await logins.start(account, {
    id,
    method,
    owner,
    first: firstLogin(ctx, call, account),
  });
};

/**
 * The sign-in the primary started under an id.
 *
 * @param {PrimaryLogins} node - This node's sign-ins
 * @param {string} id - The sign-in
 * @returns {PrimaryLogin} The sign-in
 */
const startedAs = ({ started }, id) => {
  const login = started.get(id);

  if (!login) {
    throw notFound(`no sign-in ${id}`);
  }

  return login;
};

/**
 * Starts a sign-in, or answers a start sent again with the running one.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @param {PrimaryLogins} node - This node's sign-ins
 * @param {StartCall} call - What the primary asked for
 * @returns {Promise<LoginSessionView>} The sign-in
 */
const start = async (ctx, { logins, started }, call) => {
  const { session: id } = call;
  let login = started.get(id);

  if (!login) {
    const owner = {
      actor: 'primary',
      via: 'tunnel',
      key: `primary:${call.owner}`,
    };
    login = { owner, begun: begin(ctx, logins, call, owner), code: null };
    started.set(id, login);
    setTimeout(
      () => started.delete(id),
      LOGIN_TIMEOUT_MS + LOGIN_RETAIN_MS
    ).unref();
  }

  try {
    await login.begun;
  } catch (error) {
    started.delete(id);
    throw error;
  }

  return logins.get(id, login.owner);
};

/**
 * Types a pasted code in once, however often the primary sends it.
 *
 * @param {PrimaryLogins} node - This node's sign-ins
 * @param {Extract<LoginCall, { action: 'code' }>} call - The code
 * @returns {Promise<LoginSessionView>} The sign-in
 */
const paste = async (node, { session: id, codeId, code }) => {
  const login = startedAs(node, id);

  if (login.code?.id !== codeId) {
    const sent = node.logins.submitCode(id, login.owner, code);
    login.code = { id: codeId, sent };
  }

  await login.code.sent;

  return node.logins.get(id, login.owner);
};

/**
 * Cancels a sign-in by its id, or whichever runs for an account.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @param {PrimaryLogins} node - This node's sign-ins
 * @param {Extract<LoginCall, { action: 'cancel' }>} call - Which one
 * @returns {Promise<LoginSessionView>} The sign-in
 */
const cancel = async (ctx, node, { session: id, accountId, primary }) => {
  if (id !== undefined) {
    const login = startedAs(node, id);
    // A cancel can overtake a start that still looks at the account.
    await login.begun.catch(() => {});

    return node.logins.cancel(id, login.owner);
  }

  const account = /** @type {string} */ (accountId);
  await primaryAccount(ctx, account, primary);

  return node.logins.cancelAccount(account);
};

/**
 * What a node answers its primary about signing the primary's accounts in
 * here. The CLI runs on this node as in any sign-in, and the login it saves
 * stays on it: the primary reads the state, the link and the code.
 *
 * @param {ModuleContext} ctx - The node's module context
 * @returns {Record<'account.login', (call: LoginCall) => Promise<LoginAnswer>>}
 * The handler
 */
export const nodeLoginOps = ctx => ({
  /**
   * One step of a sign-in. Every one is safe to send twice.
   *
   * @param {LoginCall} call - Start, read, code or cancel
   * @returns {Promise<LoginAnswer>} The sign-in after it
   */
  async 'account.login'(call) {
    const node = nodes.get(ctx.config);

    if (!node) {
      throw unavailable('this node signs no accounts in');
    }

    /** @type {LoginSessionView} */
    let view;

    if (call.action === 'start') {
      view = await start(ctx, node, call);
    } else if (call.action === 'code') {
      view = await paste(node, call);
    } else if (call.action === 'cancel') {
      view = await cancel(ctx, node, call);
    } else {
      const login = startedAs(node, call.session);
      await login.begun;
      view = node.logins.get(call.session, login.owner);
    }

    return answerOf(view);
  },
});
