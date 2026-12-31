import { hasErrorCode } from '#core/errors.mjs';

import { recordInbound } from './chat-audit.mjs';
import { replyTo } from './chat-replies.mjs';
import { LINK_ATTEMPTS_PER_HOUR } from './constants.mjs';
import { verifiedDestination } from './direct-message.mjs';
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
    const person = await services.people.redeemLinkCode(
      code,
      /** @type {PersonPlatform} */ (runtime.config.platform),
      {
        id: message.sender.platformId,
        channelId: runtime.id,
        chatId: message.chatId,
        lid: message.sender.lid,
        phoneLid: message.sender.phoneLid,
      }
    );
    if (person && message.chatKind === 'dm' && message.sender.phoneLid) {
      runtime.platform?.rememberPrivateAccount?.(
        message.chatId,
        message.sender.phoneLid
      );
    }
    return person;
  } catch (error) {
    if (!hasErrorCode(error, 'E_CONFLICT')) {
      throw error;
    }

    return 'taken';
  }
};

/**
 * Record a successful link and tell the sender whether personal delivery is ready.
 * @param {HubDeps} deps - Services and hub
 * @param {Inbound} inbound - Channel and message
 * @param {Person} person - Linked person
 */
const finishLink = async (deps, inbound, person) => {
  const { services } = deps;
  const { runtime, message } = inbound;
  await services.audit.record({
    actor: `chat:${person.name}`,
    actorPersonId: person.id,
    via: runtime.config.platform,
    action: 'person.link',
    target: person.id,
    data: { channelId: runtime.id, platformId: message.sender.platformId },
  });
  runtime.stats.links += 1;
  let guidance = '';
  if (runtime.config.platform === 'whatsapp' && message.chatKind === 'dm') {
    const confirmed = await verifiedDestination(
      services,
      person,
      runtime.config
    );
    if (!confirmed) {
      guidance =
        ' Personal delivery still needs confirmation. Ask your Vespiary administrator to check your first WhatsApp identity in People, then send a new link code to this bot in private once WhatsApp can verify your account.';
    }
  }
  await replyTo(
    deps,
    { ...inbound, person },
    `Linked: this ${platformLabel(runtime.config.platform)} account is ${person.name} now.${guidance}`
  );
  await recordInbound(deps, inbound, { handledAs: 'link', person });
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
  const inGroup = message.chatKind !== 'dm';

  if (inGroup && code) {
    await services.people.discardLinkCode(message.text);
  }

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

  if (inGroup) {
    await replyTo(
      deps,
      inbound,
      'Link codes work only in a private message to me. A code sent here no longer works: ask for a new one.'
    );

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

  await finishLink(deps, inbound, person);
};
