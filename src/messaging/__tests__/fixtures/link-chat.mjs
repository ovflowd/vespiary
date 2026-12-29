/** @import { Harness } from './harness.mjs' */

/**
 * Links a person's chat using the same command the platform receives.
 *
 * @param {Harness} harness - The active harness
 * @param {string} personId - The person to link
 * @param {string} channel - The channel receiving the code
 * @param {{ from: string, chatId: string, lid?: string }} address - Sender and private chat
 */
export const linkChat = async (
  harness,
  personId,
  channel,
  { from, chatId, lid }
) => {
  const { code } = await harness.services.people.createLinkCode(personId);
  await harness.receive(
    {
      from,
      ...(lid && { sender: { platformId: from, displayName: null, lid } }),
      chatKind: 'dm',
      chatId,
      text: `/link ${code}`,
    },
    channel
  );
};
