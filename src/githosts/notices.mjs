import { signInExpiry } from '#git/credentials.mjs';
import { LOST_SHOWN_MS } from '#services/git-personal.mjs';
import { item } from '#services/notification-sources.mjs';

import { catalogue } from './catalogue.mjs';

/** @import { Disconnected } from '#services/git-personal.mjs' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { Item } from '#services/notification-sources.mjs' */
/** @import { Capability } from './types.d.ts' */

const week = 7 * 24 * 60 * 60 * 1000;

/**
 * What a passkey somebody else gave a person took, and where they get it back:
 * a linked account is not one that connecting brings back.
 *
 * @param {string} personId - The person
 * @param {Disconnected} lost - Which passkey, who added it and what went
 * @returns {Item} The notice
 */
const removalNotice = (
  personId,
  { at, by, passkey, accounts = true, links }
) => {
  const what = [accounts && 'Git accounts', links && 'linked accounts']
    .filter(Boolean)
    .join(' and ');
  const again = [
    accounts && 'connect the accounts again under Git',
    links && 'link them again on your Profile',
  ]
    .filter(Boolean)
    .join(', and ');

  return item('security', `${personId}:git:${at}`, [
    `Your ${what} were removed from Vespiary`,
    `${by ?? 'Somebody'} gave you the passkey “${passkey}”. Whoever holds it can sign in as you. If you know about it, ${again}.`,
    at,
    accounts ? '/profile/git' : '/profile',
    'critical',
  ]);
};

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
 * within a week, an account linked to them within the last one, and a passkey
 * somebody else gave them, which cost them their accounts. A gh or glab sign-in
 * renews itself.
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
  const links = await services.git.of(personId).gitLinks();
  for (const { id, host, login, linkedAt } of links) {
    if (now - linkedAt <= week) {
      rows.push(
        item('security', `${personId}:link:${id}:${linkedAt}`, [
          `${login} on ${host} is linked to you`,
          'What that account writes there counts as yours. If you did not link it, unlink it on your Profile.',
          linkedAt,
          '/profile',
        ])
      );
    }
  }
  const lost = await services.git.disconnectedBy(personId);
  if (lost && now - lost.at <= LOST_SHOWN_MS) {
    rows.push(removalNotice(personId, lost));
  }
};
