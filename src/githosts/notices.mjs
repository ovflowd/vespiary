import { signInExpiry } from '#git/credentials.mjs';
import { item } from '#services/notification-sources.mjs';

import { catalogue } from './catalogue.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { Item } from '#services/notification-sources.mjs' */
/** @import { Capability } from './types.d.ts' */

const week = 7 * 24 * 60 * 60 * 1000;

/**
 * Surface live permission requests and approaching expiry to administrators.
 * @param {Services} services - Git accounts
 * @param {number} now - Clock
 * @param {Item[]} rows - Notification feed
 * @returns {Promise<void>}
 */
export const gitHostNotices = async (services, now, rows) => {
  const accounts = await services.git.listAccounts();
  for (const account of accounts) {
    const path = `/integrations/git?reauthorize=${encodeURIComponent(account.id)}`;
    const state = account.connection;
    if (state?.requestedAt !== null && state?.requestedAt !== undefined) {
      const missing = /** @type {Capability[]} */ (Object.keys(state.needs));
      rows.push(
        item('account', `${account.id}:permissions:${state.requestedAt}`, [
          `${account.label} needs more permissions`,
          `${missing.map(group => catalogue[group].label).join(', ')} · Re-authorize`,
          state.requestedAt,
          path,
        ])
      );
    }
    const expiry = signInExpiry(account, now);
    if (state && expiry !== null && expiry - now <= week) {
      rows.push(
        item('account', `${account.id}:expiry:${expiry}`, [
          `${account.label} credential ${expiry <= now ? 'expired' : 'expires soon'}`,
          'Re-authorize',
          expiry - week,
          path,
          expiry <= now ? 'critical' : 'warning',
        ])
      );
    }
  }
};
