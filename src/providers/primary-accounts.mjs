import { isDeepStrictEqual } from 'node:util';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { shellQuote } from '#core/shell.mjs';
import { PRIMARY_ACCOUNTS } from '#services/constants.mjs';
import { currentReceipt } from '#services/terms.mjs';
import { TERMS } from '#web/lib/terms.mjs';

/** @import { output } from 'zod' */
/** @import { Account, Services } from '#services/types.d.ts' */
/** @import { accountsAnswer } from './login-protocol.mjs' */

/** @typedef {output<typeof accountsAnswer>} AccountsAnswer */
/** @typedef {Exclude<AccountsAnswer['byId'][string], string | null>} PrimaryAccount */
/** @typedef {NonNullable<PrimaryAccount['terms']>} PrimaryTerms */

/**
 * What a node notes of an account it has from its primary.
 *
 * @typedef {object} AccountNote
 * @property {number} at - When it was signed in first
 * @property {string} primary - Which primary it came from
 * @property {boolean} off - Whether the primary, not somebody on this node,
 * switched it off
 * @property {string | null} problem - Why it does not follow in everything
 */

/**
 * The accounts this node has from a primary.
 *
 * @param {Pick<Services, 'kv'>} services - The node's services
 * @returns {Promise<Map<string, AccountNote>>} Its notes, by account id
 */
export const primaryNotes = async ({ kv }) => {
  /** @type {Map<string, AccountNote>} */
  const notes = new Map();
  const ids = await kv.keys(PRIMARY_ACCOUNTS);

  for (const id of ids) {
    const note = await kv.get(PRIMARY_ACCOUNTS, id);
    notes.set(id, note);
  }

  return notes;
};

/**
 * Changes an account's note. An account that has none is this node's own and
 * gets none.
 *
 * @param {Services} services - The node's services
 * @param {string} id - The account
 * @param {Partial<AccountNote>} change - What is new
 * @returns {Promise<void>}
 */
export const noteAccount = async ({ kv }, id, change) => {
  const note = await kv.get(PRIMARY_ACCOUNTS, id);
  const next = { ...note, ...change };

  if (note && !isDeepStrictEqual(next, note)) {
    await kv.set(PRIMARY_ACCOUNTS, id, next);
  }
};

/**
 * Stores the acceptance the primary's owner gave: the same person, account
 * and terms, so it counts on this node too.
 *
 * @param {Services} services - The node's services
 * @param {{ id: string, provider: string }} account - The account
 * @param {PrimaryTerms} terms - The acceptance
 * @returns {Promise<void>}
 */
export const recordTerms = async (
  services,
  { id, provider },
  { at, ...terms }
) => {
  await services.terms.record(
    {
      ...terms,
      kind: provider,
      via: 'primary',
      personId: null,
      termsAccepted: true,
    },
    id,
    at
  );
};

/**
 * Changes an account as its primary asked, with a record of it.
 *
 * @param {Services} services - The node's services
 * @param {string} id - The account
 * @param {{ label?: string, weight?: number, enabled?: boolean }} patch - What
 * is new
 * @returns {Promise<void>}
 */
const updateRow = async ({ accounts, audit }, id, patch) => {
  await accounts.update(id, patch);
  await audit.record({
    actor: 'primary',
    via: 'primary',
    action: 'account.update',
    target: id,
    data: patch,
  });
};

/**
 * Makes room for a label the primary gives one of its accounts. Another
 * account of the primary steps aside, since it has another label by now or is
 * going. One of this node's own is never touched.
 *
 * @param {Services} services - The node's services
 * @param {{ id: string, provider: string, label: string }} account - The
 * account and its label
 * @param {string} primary - The primary
 * @returns {Promise<void>}
 */
export const claimLabel = async (
  services,
  { id, provider, label },
  primary
) => {
  const accounts = await services.accounts.list({ provider });
  const holder = accounts.find(item => item.label === label && item.id !== id);

  if (!holder) {
    return;
  }

  const note = await services.kv.get(PRIMARY_ACCOUNTS, holder.id);

  if (note?.primary !== primary) {
    const name = `${provider}/${label}`;

    throw conflict(
      `this node already has an account ${name} of its own: rename it there with \`vespiary accounts update ${shellQuote(name)} --label <label>\`, or remove it with \`vespiary accounts rm ${shellQuote(name)}\``
    );
  }

  await updateRow(services, holder.id, { label: holder.id });
};

/**
 * Why an account cannot have the primary's label here, or null once it can.
 *
 * @param {Services} services - The node's services
 * @param {Parameters<typeof claimLabel>[1]} account - The account and label
 * @param {string} primary - The primary
 * @returns {Promise<string | null>} The reason
 */
const labelProblem = async (services, account, primary) => {
  try {
    await claimLabel(services, account, primary);

    return null;
  } catch (error) {
    if (!isVespiaryError(error)) {
      throw error;
    }

    return error.message;
  }
};

/**
 * Stores the primary's acceptance, unless this node has one or does not know
 * its version of the terms.
 *
 * @param {Services} services - The node's services
 * @param {Account} account - The account
 * @param {PrimaryTerms | null | undefined} terms - The acceptance, if any
 * @returns {Promise<void>}
 */
const followTerms = async (services, account, terms) => {
  const { provider, id } = account;

  if (terms?.version !== TERMS[provider].version) {
    return;
  }

  const item = { kind: provider, ref: id };
  const receipt = await currentReceipt(services, item, false);

  if (!receipt) {
    await recordTerms(services, account, terms);
  }
};

/**
 * Makes an account on this node like the primary's: label, weight, switch and
 * terms. Its login is not looked at, so one that ended only holds its jobs. A
 * switch somebody set to off on this node stays off.
 *
 * @param {Services} services - The node's services
 * @param {{ row: Account, note: AccountNote }} account - The account here
 * @param {PrimaryAccount | null} said - The primary's, or null when it has
 * none, which only switches this one off
 * @returns {Promise<Pick<AccountNote, 'problem'>>} Why it does not follow in
 * everything
 */
export const followAccount = (services, { row, note }, said) =>
  services.kv.transaction(async () => {
    const { id, provider } = row;
    const on = said?.enabled === true;
    const { label, weight } = said ?? row;
    /** @type {string | null} */
    let problem = null;

    if (label !== row.label) {
      const wanted = { id, provider, label };
      problem = await labelProblem(services, wanted, note.primary);
    }

    const next = {
      label: problem === null ? label : row.label,
      weight,
      enabled: on && (row.enabled || note.off),
    };

    if (on && !next.enabled) {
      problem ??= `somebody disabled it on this node: run \`vespiary accounts enable ${id}\` there`;
    }

    const patch = Object.fromEntries(
      Object.entries(next).filter(
        ([name, value]) =>
          value !== row[/** @type {keyof typeof next} */ (name)]
      )
    );

    if (Object.keys(patch).length > 0) {
      await updateRow(services, id, patch);
    }

    await followTerms(services, row, said?.terms);

    const off = !on && (note.off || row.enabled);
    await noteAccount(services, id, { off, problem });

    return { problem };
  });
