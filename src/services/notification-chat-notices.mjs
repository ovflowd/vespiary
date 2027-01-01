/**
 * Notifications about chat accounts: connected to somebody, or removed from
 * them.
 */

import { DAY_MS } from '#core/constants.mjs';

import { RELINK } from './chat-removal.mjs';
import { accountName } from './identity-proofs.mjs';
import { item } from './notification-sources.mjs';

/** @import { Item } from './notification-sources.mjs' */
/** @import { Services } from './types.d.ts' */

/** How long a chat account connected to somebody stays in their inbox. */
const NEW_ACCOUNT_MS = 7 * DAY_MS;

/**
 * Tells somebody of a chat account that was just connected to them.
 * @param {Services} s - Live sources
 * @param {string} personId - Whose accounts
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination
 * @returns {Promise<void>}
 */
export const chatAccountNotices = async (s, personId, now, rows) => {
  const added = await s.people.recentChatAccounts(
    personId,
    now - NEW_ACCOUNT_MS
  );
  for (const account of added) {
    const unproven = account.proven
      ? ''
      : 'It is unproven, so it cannot approve from chat. ';
    rows.push(
      item(
        'security',
        `${personId}:${account.platform}:${account.id}:${account.at}`,
        [
          `A ${accountName(account)} was connected to you`,
          `${unproven}Not yours? Remove it, or ask an owner to.`,
          account.at,
          '/profile',
          'warning',
        ]
      )
    );
  }
};

/** How long a removal of chat accounts stays in notifications. */
const REMOVED_NOTICE_MS = 30 * DAY_MS;

/**
 * Tells somebody which chat accounts were removed from them and how to link
 * them again.
 * @param {Services} s - Live sources
 * @param {string} personId - Whose accounts
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination
 * @returns {Promise<void>}
 */
export const removedAccountNotices = async (s, personId, now, rows) => {
  const notes = await s.people.chatRemovals();
  const mine = notes.find(note => note.personId === personId)?.removal;

  if (!mine || mine.at <= now - REMOVED_NOTICE_MS) {
    return;
  }

  for (const [index, account] of mine.accounts.entries()) {
    rows.push(
      item('security', `${personId}:removed:${mine.at}:${index}`, [
        `Your ${account} was removed`,
        `Chat notices and approvals there have stopped. ${RELINK}`,
        mine.at,
        '/profile',
        'warning',
      ])
    );
  }
};

/**
 * Tells owners whose chat accounts the upgrade removed: who cannot sign in
 * reads no notification, and waits for an owner's code.
 * @param {Services} s - Live sources
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination
 * @returns {Promise<void>}
 */
export const upgradeRemovalNotice = async (s, now, rows) => {
  const notes = await s.people.chatRemovals();
  const upgraded = notes.filter(
    ({ removal }) =>
      removal.why === 'upgrade' && removal.at > now - REMOVED_NOTICE_MS
  );

  if (!upgraded.length) {
    return;
  }

  const people = await s.people.list();
  const names = people
    .filter(person => upgraded.some(note => note.personId === person.id))
    .map(person => person.name);

  rows.push(
    item('doctor', 'chatAccountsRemoved', [
      `The upgrade removed chat accounts of ${names.length} ${names.length === 1 ? 'person' : 'people'}`,
      `No chat notices or approvals until they link again with a link code. Make one for anyone without a passkey. Affected: ${names.join(', ')}`,
      upgraded[0].removal.at,
      '/people',
      'warning',
    ])
  );
};
