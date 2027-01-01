import { hasErrorCode } from '#core/errors.mjs';

import { recordInbound } from './chat-audit.mjs';
import { replyTo } from './chat-replies.mjs';
import { LINK_ATTEMPTS_PER_HOUR } from './constants.mjs';
import { platformLabel } from './model.mjs';

/**
 * @import {
 *   Person,
 *   Platform as PersonPlatform,
 * } from '#services/types.d.ts'
 */
/** @import { HubDeps, Inbound } from './types.d.ts' */

/**
 * Redeems a link code for the sender's platform account.
 *
 * @param {HubDeps} deps - Services
 * @param {Inbound} inbound - Channel and message
 * @param {string} code - The code typed
 * @returns {Promise<Person | null | 'taken'>} The person, null for a bad code,
 * `taken` for someone else's account
 */
const redeem = async ({ services }, { runtime, message }, code) => {
  try {
    return await services.people.redeemLinkCode(
      code,
      /** @type {PersonPlatform} */ (runtime.config.platform),
      {
        id: message.sender.platformId,
        channelId: runtime.id,
        chatId: message.chatId,
      }
    );
  } catch (error) {
    if (!hasErrorCode(error, 'E_CONFLICT')) {
      throw error;
    }

    return 'taken';
  }
};

/** What a code sent to a group is told. */
const EXPOSED =
  'Link codes work only in a private message to me. A code sent here no longer works: ask for a new one.';

/**
 * Ends every link code a group message shows, whoever sent it and however: as
 * words of its own, forwarded or quoted. Everybody there can read it.
 *
 * @param {HubDeps} deps - Services and hub
 * @param {Inbound} inbound - Channel and message
 * @param {boolean} answered - Whether `linkAccount` answers this message
 * @returns {Promise<void>}
 */
export const endShownCodes = async (deps, inbound, answered) => {
  const { message } = inbound;

  if (message.chatKind === 'dm') {
    return;
  }

  const texts = [
    message.text,
    message.quoted?.text,
    ...message.forwarded.map(({ text }) => text),
  ];
  const ended = await deps.services.people.discardLinkCode(texts.join('\n'));

  if (ended > 0 && !answered) {
    await replyTo(deps, inbound, EXPOSED);
  }
};

/**
 * Handles `/link <code>`: links the sender's account to the person the code was
 * made for. Codes are taken in private chats only, and one sent to the group is
 * used up. Attempts are rate limited per account, and the only thing ever read
 * from an unknown sender.
 *
 * @param {HubDeps} deps - Services and hub
 * @param {Inbound} inbound - Channel and message
 * @param {string | undefined} code - The code typed, if any
 * @returns {Promise<void>}
 */
export const linkAccount = async (deps, inbound, code) => {
  const { services, hub } = deps;
  const { runtime, message } = inbound;
  const platformId = message.sender.platformId;

  const allowed = hub.limiter.take(
    `link:${runtime.id}:${platformId}`,
    LINK_ATTEMPTS_PER_HOUR
  );

  if (!allowed) {
    return;
  }

  if (!code) {
    await replyTo(
      deps,
      inbound,
      'Usage: `/link <code>` with the code from Vespiary, written by you and not forwarded.'
    );

    return;
  }

  // `endShownCodes` has ended it.
  if (message.chatKind !== 'dm') {
    await replyTo(deps, inbound, EXPOSED);

    return;
  }

  const person = await redeem(deps, inbound, code);

  if (person === 'taken') {
    await replyTo(
      deps,
      inbound,
      'This account is already linked to someone else.'
    );

    return;
  }

  if (!person) {
    await replyTo(deps, inbound, 'That code is unknown or has expired.');

    return;
  }

  await services.audit.record({
    actor: `chat:${person.name}`,
    actorPersonId: person.id,
    via: runtime.config.platform,
    action: 'person.link',
    target: person.id,
    data: { channelId: runtime.id, platformId },
  });
  runtime.stats.links += 1;
  await replyTo(
    deps,
    { ...inbound, person },
    `Linked: this ${platformLabel(runtime.config.platform)} account is ${person.name} now.`
  );
  await recordInbound(deps, inbound, { handledAs: 'link', person });
};
