/**
 * A chat account acts as its person, so they are told when one is connected to
 * them or removed from them: on the chats they have already, and in the
 * dashboard's notifications.
 */

import { RELINK } from '#services/chat-removal.mjs';
import { accountName, proofKey } from '#services/identity-proofs.mjs';

import { identityOn } from './model.mjs';
import { deliverInbox } from './notification-delivery.mjs';
import { enqueueInternal } from './outbox.mjs';

/** @import { ChatAccount } from '#services/identity-proofs.mjs' */
/** @import { Person, Platform } from '#services/types.d.ts' */
/** @import { ChannelConfig, HubDeps } from './types.d.ts' */

/**
 * The bots that reach a person on an account they had before, one for each
 * platform: never the new account, which may be somebody else's.
 *
 * @param {ChannelConfig[]} channels - The configured channels
 * @param {Person} person - Who is told
 * @param {ChatAccount[]} added - The accounts that are news
 * @returns {ChannelConfig[]} Where to send it
 */
const earlierChats = (channels, person, added) => {
  const news = new Set(added.map(({ platform, id }) => proofKey(platform, id)));
  const byPlatform = new Map(
    channels
      .filter(({ enabled, dm }) => enabled && dm)
      .map(channel => [channel.platform, channel])
  );

  return [...byPlatform.values()].filter(({ platform }) => {
    const id = identityOn(person, /** @type {Platform} */ (platform));

    return id !== null && !news.has(proofKey(platform, id));
  });
};

/**
 * @param {ChatAccount[]} added - The accounts that are news
 * @returns {string} The private message
 */
const noticeText = added =>
  [
    ...added.map(
      account =>
        `A ${accountName(account)} was connected to you${account.proven ? '' : '. It is unproven, so it cannot approve from chat'}.`
    ),
    'Not yours? Remove it on the dashboard, or ask an owner to.',
  ].join('\n');

/**
 * Tells people of the chat accounts connected to them since the last look. A
 * person who is told twice is better off than one who never is, so each is
 * marked only once their message is queued.
 *
 * @param {HubDeps} deps - The leader's messaging
 * @returns {Promise<void>}
 */
export const tellNewAccounts = async ({ hub, services, clock }) => {
  const leading = await hub.leading();

  if (!leading) {
    return;
  }

  const news = await services.people.untoldChatAccounts();

  if (!news.length) {
    return;
  }

  const { channels } = await services.settings.get('messaging');

  for (const { personId, accounts } of news) {
    const person = await services.people.get(personId, { idOnly: true });

    for (const channel of earlierChats(channels, person, accounts)) {
      await enqueueInternal(
        services,
        {
          kind: 'info',
          text: noticeText(accounts),
          recipientIds: [personId],
          channel: channel.id,
          dm: true,
        },
        clock.now()
      );
    }

    await services.people.markChatAccountsTold(personId, accounts);
  }
};

/** Why an account went, as its person is told. */
const REMOVED_BECAUSE = {
  upgrade: 'no link code of your own shows that it is yours',
  passkey: 'somebody else linked it before you could sign in',
};

/**
 * Tells people of the chat accounts removed from them, on the accounts they
 * still have. Whoever has none reads it in their dashboard notifications.
 *
 * @param {HubDeps} deps - The leader's messaging
 * @returns {Promise<void>}
 */
const tellRemovedAccounts = async ({ hub, services, clock }) => {
  const leading = await hub.leading();

  if (!leading) {
    return;
  }

  const notes = await services.people.chatRemovals();
  const due = notes.filter(({ removal }) => !removal.told);

  if (!due.length) {
    return;
  }

  const { channels } = await services.settings.get('messaging');

  for (const { personId, removal } of due) {
    const person = await services.people.get(personId, { idOnly: true });
    const text = [
      ...removal.accounts.map(
        account =>
          `Your ${account} was removed: ${REMOVED_BECAUSE[removal.why]}. It gets no notices and approves nothing until you link it again.`
      ),
      RELINK,
    ].join('\n');

    for (const channel of earlierChats(channels, person, [])) {
      await enqueueInternal(
        services,
        {
          kind: 'info',
          text,
          recipientIds: [personId],
          channel: channel.id,
          dm: true,
        },
        clock.now()
      );
    }

    await services.people.markRemovalTold(personId, removal);
  }
};

/**
 * The minute's private deliveries: the inbox digests people subscribed to,
 * then news of chat accounts.
 *
 * @param {HubDeps} deps - The leader's messaging
 * @returns {Promise<void>}
 */
export const deliverDue = async deps => {
  await deliverInbox(deps);
  await tellNewAccounts(deps);
  await tellRemovedAccounts(deps);
};
