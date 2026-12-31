import { hasErrorCode } from '#core/errors.mjs';
import { listensTo } from '#services/permissions.mjs';

import { queueOn } from './channel-runtime.mjs';
import { recordInbound } from './chat-audit.mjs';
import { replyTo } from './chat-replies.mjs';
import { LINK_ATTEMPTS_PER_HOUR } from './constants.mjs';
import { verifiedDestination } from './direct-message.mjs';
import { parseCommand } from './intent.mjs';
import { platformLabel } from './model.mjs';
import { isPhoneJid } from './platforms/whatsapp-jid.mjs';
import { settleSender } from './unnamed-senders.mjs';

/**
 * @import {
 *   Person,
 *   Platform as PersonPlatform,
 * } from '#services/types.d.ts'
 */
/** @import { ChannelRuntime, HubDeps, Inbound, PlatformMessage } from './types.d.ts' */

/**
 * Redeems a link code for the sender's platform account.
 *
 * @param {HubDeps} deps - Services
 * @param {Inbound} inbound - Channel and message
 * @param {string} code - The code typed
 * @param {string} [phoneLid] - Fresh account evidence from the adapter
 * @returns {Promise<Person | null | 'taken'>} The person, null for a bad code,
 * `taken` for someone else's account
 */
const redeem = async ({ services }, { runtime, message }, code, phoneLid) => {
  try {
    const person = await services.people.redeemLinkCode(
      code,
      /** @type {PersonPlatform} */ (runtime.config.platform),
      {
        id: message.sender.platformId,
        channelId: runtime.id,
        chatId: message.chatId,
        lid: message.sender.lid,
        phoneLid,
      }
    );
    if (person && phoneLid) {
      runtime.platform?.rememberPrivateAccount?.(message.chatId, phoneLid);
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

  if (phoneLinkAttempt(runtime, message)) {
    queueOn(
      runtime,
      'links',
      () => verifyPhoneLink(deps, inbound, code),
      error =>
        deps.log.warn(
          { err: error, channel: runtime.id },
          'private link failed'
        )
    );
    return;
  }
  await completeLink(deps, inbound, code);
};

/**
 * Phone-addressed links need fresh evidence before settling any cached alias.
 * @param {ChannelRuntime} runtime - Active channel
 * @param {unknown} raw - Incoming message
 * @returns {boolean} Whether this link needs deferred verification
 */
export const phoneLinkAttempt = (runtime, raw) => {
  const message = /** @type {Partial<PlatformMessage> | null} */ (raw);
  if (
    !runtime.platform?.resolveDmAccount ||
    message?.chatKind !== 'dm' ||
    !isPhoneJid(message.chatId) ||
    typeof message.text !== 'string'
  ) {
    return false;
  }
  const command = parseCommand(message.text);
  return command?.name === 'link' && Boolean(command.args[0]);
};

/**
 * Resolve the authenticated phone's current account outside the inbound lane.
 * @param {HubDeps} deps - Services and hub
 * @param {Inbound} inbound - Admitted private link
 * @param {string} code - Code typed by the sender
 */
const verifyPhoneLink = async (deps, inbound, code) => {
  const { runtime, message } = inbound;
  const adapter = runtime.platform;
  if (!adapter?.resolveDmAccount) {
    return;
  }
  const phoneLid = await adapter.resolveDmAccount(message.chatId);
  const leading = await deps.hub.leading();
  if (!leading || runtime.platform !== adapter) {
    return;
  }
  const evidence = phoneLid
    ? { ...message, sender: { ...message.sender, lid: phoneLid } }
    : message;
  const raw = await settleSender(deps, runtime, evidence);
  const settled = /** @type {PlatformMessage | null} */ (raw);
  if (!settled) {
    runtime.stats.droppedUnknown += 1;
    return;
  }
  const current = await deps.services.people.findByIdentity(
    'whatsapp',
    settled.sender.platformId
  );
  if (
    current &&
    (!runtime.config.dm ||
      !runtime.config.commands ||
      !listensTo(current, { chatKind: 'dm', channelId: runtime.id }))
  ) {
    return;
  }
  await completeLink(deps, { ...inbound, message: settled }, code, phoneLid);
};

/**
 * Redeem the code under the People lock and respond to the sender.
 * @param {HubDeps} deps - Services and hub
 * @param {Inbound} inbound - Admitted link
 * @param {string} code - Code typed by the sender
 * @param {string} [phoneLid] - Fresh account evidence from the adapter
 */
const completeLink = async (deps, inbound, code, phoneLid) => {
  const person = await redeem(deps, inbound, code, phoneLid);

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
