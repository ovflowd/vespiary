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

/**
 * What concerns only the person whose Git accounts they are: a token that ends
 * within a week, and a passkey somebody else gave them, which cost them their
 * accounts. A gh or glab sign-in renews itself.
 * @param {Services} services - Git accounts
 * @param {string} personId - Whose inbox it is
 * @param {number} now - Clock
 * @param {Item[]} rows - Notification feed
 * @returns {Promise<void>}
 */
export const ownGitNotices = async (services, personId, now, rows) => {
  const path = '/profile/git';
  const accounts = await services.git.of(personId).listAccounts();
  for (const { id, host, method, expiresAt } of accounts) {
    if (method !== 'cli' && expiresAt !== null && expiresAt - now <= week) {
      const over = expiresAt <= now;
      rows.push(
        item('account', `${id}:own:${expiresAt}`, [
          `Your token for ${host} ${over ? 'has expired' : 'expires soon'}`,
          'Renew it in your profile',
          expiresAt - week,
          path,
          over ? 'critical' : 'warning',
        ])
      );
    }
  }
  const lost = await services.git.disconnectedBy(personId);
  if (lost && now - lost.at <= week) {
    rows.push(
      item('security', `${personId}:git:${lost.at}`, [
        'Your Git accounts were removed from Vespiary',
        `${lost.by ?? 'Somebody'} gave you the passkey “${lost.passkey}”. Whoever holds it can sign in as you. Connect the accounts again if you know about it.`,
        lost.at,
        path,
        'critical',
      ])
    );
  }
};
