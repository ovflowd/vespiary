import { rm } from 'node:fs/promises';

import { invalid } from '#core/errors.mjs';
import { usesAccount } from '#executor/state.mjs';
import { accountHome } from '#providers/accounts.mjs';
import { accountsAnswer } from '#providers/login-protocol.mjs';
import {
  followAccount,
  noteAccount,
  primaryNotes,
} from '#providers/primary-accounts.mjs';
import { signingIn } from '#providers/primary-logins.mjs';
import { signedOut } from '#services/account-selection.mjs';
import { PRIMARY_ACCOUNTS } from '#services/constants.mjs';

import { PROBLEM_CHARS } from './constants.mjs';

/** @import { Logger } from 'pino' */
/** @import { AccountNote, AccountsAnswer } from '#providers/primary-accounts.mjs' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * What a heartbeat says of a failure.
 *
 * @param {unknown} error - The failure
 * @returns {string} Its message, cut
 */
const problemOf = error =>
  /** @type {Error} */ (error).message.slice(0, PROBLEM_CHARS);

/**
 * What this node tells its primary of the accounts it has from it: whether
 * each is signed in here, and why one does not follow in everything. A login
 * that cannot be looked at is reported as such, since the primary says nothing
 * of an account it does not hear of. Any other failure is logged and the
 * heartbeat goes without them.
 *
 * @param {ModuleContext} ctx - The satellite
 * @param {Logger} log - Where a failure goes
 * @returns {Promise<{ logins?: { id: string, signedIn: boolean, problem: string | null }[] }>}
 * The accounts, for the heartbeat's stats
 */
export const loginStats = async ({ services, paths }, log) => {
  try {
    const notes = await primaryNotes(services);
    const accounts = await services.accounts.list();
    const logins = [];

    for (const [id, { problem }] of notes) {
      const row = accounts.find(account => account.id === id);
      const login = { id, signedIn: false, problem: problem ?? null };

      if (row) {
        try {
          const out = await signedOut(paths.home, row);
          login.signedIn = !out;
        } catch (error) {
          login.problem = problemOf(error);
        }
      }

      logins.push(login);
    }

    return { logins };
  } catch (error) {
    log.warn({ err: error }, 'could not look at the logins to report');

    return {};
  }
};

/**
 * Removes an account that was deleted, on the primary or by somebody here,
 * with its login. It waits, switched off, while a job or a sign-in may still
 * use the login: that would write the files again. The files go before the
 * note, so whatever fails is tried again with the next heartbeat.
 *
 * @param {ModuleContext} ctx - The satellite
 * @param {string} id - The account
 * @param {Account} [row] - The account here, if it is still there
 * @returns {Promise<void>}
 */
const forget = async (ctx, id, row) => {
  const { services, paths } = ctx;
  const used = await usesAccount(paths, { id, provider: row?.provider });

  if (used || signingIn(ctx, id)) {
    return;
  }

  // A sign-in may have ended meanwhile, which stored the account again.
  const accounts = await services.accounts.list();
  const stored = !row && accounts.some(account => account.id === id);

  if (stored || signingIn(ctx, id)) {
    return;
  }

  await rm(accountHome(paths.home, id), { recursive: true, force: true });
  await services.kv.transaction(async () => {
    if (row) {
      await services.accounts.remove(id);
      await services.audit.record({
        actor: 'primary',
        via: 'primary',
        action: 'account.delete',
        target: id,
      });
    }

    await services.kv.delete(PRIMARY_ACCOUNTS, id);
  });
  ctx.log.info({ accountId: id }, "removed a deleted account's login");
};

/**
 * Runs what brings one account in line. What stops it is noted for the next
 * heartbeat, and logged once until it changes.
 *
 * @param {ModuleContext} ctx - The satellite
 * @param {{ id: string, note: AccountNote }} account - The account
 * @param {Logger} log - Where a problem goes
 * @param {() => Promise<string | null | void>} step - What to do, which
 * answers why the account does not follow in everything
 * @returns {Promise<void>}
 */
const settle = async (ctx, { id, note }, log, step) => {
  let problem;

  try {
    problem = await step();
  } catch (error) {
    problem = problemOf(error);
    await noteAccount(ctx.services, id, { problem });
  }

  if (problem && problem !== note.problem) {
    log.warn(
      { accountId: id, problem },
      'an account does not follow the primary'
    );
  }
};

/**
 * Removes the logins of accounts somebody removed on this node. It does not
 * wait for the primary, which may have removed this node.
 *
 * @param {ModuleContext} ctx - The satellite
 * @param {Logger} log - Where a problem goes
 * @returns {Promise<void>}
 */
export const forgetRemoved = async (ctx, log) => {
  try {
    const notes = await primaryNotes(ctx.services);
    const accounts = await ctx.services.accounts.list();

    for (const [id, note] of notes) {
      if (!accounts.some(account => account.id === id)) {
        await settle(ctx, { id, note }, log, () => forget(ctx, id));
      }
    }
  } catch (error) {
    log.warn({ err: error }, 'could not look for logins to remove');
  }
};

/**
 * Brings one account in line with what the primary says of it.
 *
 * @param {ModuleContext} ctx - The satellite
 * @param {{ id: string, note: AccountNote }} account - The account
 * @param {AccountsAnswer['byId'][string] | undefined} said - What the primary
 * says, undefined for nothing
 * @returns {Promise<string | null>} Why it does not follow in everything
 */
const followOne = async (ctx, { id, note }, said) => {
  const accounts = await ctx.services.accounts.list();
  const row = accounts.find(account => account.id === id);

  // The next round takes care of one that was removed here just now.
  if (!row || said === undefined) {
    return note.problem;
  }

  if (said === 'deleted') {
    await followAccount(ctx.services, { row, note }, null);
    await forget(ctx, id, row);

    return null;
  }

  if (said === 'unreadable') {
    throw invalid(
      'this node cannot read what its primary says of the account: update the node'
    );
  }

  const { problem } = await followAccount(ctx.services, { row, note }, said);

  return problem;
};

/**
 * Follows the primary's accounts, as a heartbeat's answer has them. Only
 * accounts signed in from a primary: this node's own are never looked at. One
 * of another primary than the one that answers is switched off, whatever is
 * said of it.
 *
 * @param {ModuleContext} ctx - The satellite
 * @param {unknown} answer - What the primary says, undefined from an older one
 * @param {Logger} log - Where a problem goes, once until it changes
 * @returns {Promise<void>}
 */
export const followAccounts = async (ctx, answer, log) => {
  if (answer === undefined) {
    return;
  }

  const { data, error } = accountsAnswer.safeParse(answer);

  if (!data) {
    log.warn({ err: error }, "could not read the primary's accounts");

    return;
  }

  const notes = await primaryNotes(ctx.services);

  for (const [id, note] of notes) {
    const said = note.primary === data.primary ? data.byId[id] : null;
    const account = { id, note };

    await settle(ctx, account, log, () => followOne(ctx, account, said));
  }
};
