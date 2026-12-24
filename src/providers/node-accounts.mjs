import { DELETED_ACCOUNTS } from '#services/constants.mjs';
import { currentReceipt } from '#services/terms.mjs';

import { loginsReport } from './login-protocol.mjs';

/** @import { Account, Services } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { AccountsAnswer, PrimaryTerms } from './primary-accounts.mjs' */

/**
 * An owner's acceptance of the current terms, which counts for the same
 * account on every node.
 *
 * @param {Services} services - The primary's services
 * @param {Account} account - The account
 * @returns {Promise<PrimaryTerms | null>} Which version, who and when, or null
 * when nobody accepted it yet
 */
export const acceptedTerms = async (services, { provider, id }) => {
  const receipt = await currentReceipt(
    services,
    { kind: provider, ref: id },
    false
  );

  return (
    receipt && {
      version: receipt.version,
      person: String(receipt.person ?? '').slice(0, 200),
      at: Number(receipt.at),
    }
  );
};

/**
 * What this primary says of the accounts a node has from it. Only a CLI login
 * can be on a node, so nothing is said of any other account a node names.
 *
 * @param {Pick<ModuleContext, 'services' | 'secrets'>} ctx - The primary
 * @param {unknown} report - The node's `stats.logins`
 * @returns {Promise<AccountsAnswer>} The answer
 */
export const accountsToSend = async ({ services, secrets }, report) => {
  const primary = secrets.primaryId;
  const { data: logins = [] } = loginsReport.safeParse(report);
  /** @type {AccountsAnswer['byId']} */
  const byId = {};

  if (logins.length === 0) {
    return { primary, byId };
  }

  const accounts = await services.accounts.list();

  for (const { id } of logins) {
    const account = accounts.find(
      item => item.id === id && item.authKind === 'cli_login'
    );

    if (account) {
      const { label, weight, enabled } = account;
      const terms = await acceptedTerms(services, account);
      byId[id] = { label, weight, enabled, terms };
    } else {
      const deleted = await services.kv.get(DELETED_ACCOUNTS, id);
      byId[id] = deleted ? 'deleted' : null;
    }
  }

  return { primary, byId };
};
