import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Entry } from '../../components/key-values.mjs';
import { api, ApiError } from '../../lib/api.mjs';
import { dateTime, providerLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Reads an account.
 *
 * @param {string} id - The encoded id
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<any>} The account
 */
export const loadAccount = async (id, signal) => {
  try {
    const result = await api.get(`/accounts/${id}`, { signal });
    return result;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return { id: decodeURIComponent(id), removed: true };
    }
    throw error;
  }
};

/**
 * An account by its name and provider, with a message for unavailable records.
 *
 * @param {string} id - The account
 * @param {any[]} [accounts] - Those that were found
 * @param {string} [lastUsed] - Label recorded on the node that ran the job
 * @returns {string} e.g. `team · Claude Code`
 */
const accountName = (id, accounts, lastUsed) => {
  const account = accounts?.find(item => item.id === id);

  if (!account) {
    return lastUsed ?? 'Account name unavailable';
  }
  return account.removed
    ? 'Account no longer exists'
    : `${account.label} · ${providerLabel(account.provider)}`;
};

/**
 * @param {{job:any,accounts?:any[],reload?:()=>void}} props - Policy and last attempt
 * @returns {Markup} The assigned account or automatic selection, with any
 * account changes
 */
export const JobAccount = ({ job, accounts, reload }) => html`
  <${Entry} term="Account"
    >${job.accountId ? accountName(job.accountId, accounts) : 'Automatic'}${job.metadata?.accountFailover ? ' (failover allowed)' : ''}
    ${
      job.accountHold &&
      html`<p class="error">
        ${job.accountHold}${job.accountHoldUntil ? ` until ${dateTime(job.accountHoldUntil)}` : ''}
      </p>`
    }
    ${
      isAdmin() &&
      job.state === 'queued' &&
      job.accountId &&
      html`<${ActionButton}
        onClick=${async () => {
          await api.patch(`/jobs/${encodeURIComponent(job.id)}/model`, {
            accountId: null,
          });
          reload?.();
        }}
        >Switch to Automatic<//
      >`
    }
  <//>
  ${
    job.metadata?.usedAccountId &&
    html`<${Entry} term="Account used"
      >${accountName(
        job.metadata.usedAccountId,
        accounts,
        job.metadata.usedAccountLabel &&
          `${job.metadata.usedAccountLabel} · ${providerLabel(job.provider)}`
      )}<//
    >`
  }
`;
