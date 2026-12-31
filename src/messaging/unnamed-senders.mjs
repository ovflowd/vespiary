import { DAY_MS } from '#core/constants.mjs';
import { MAX_EVENT_LIST_LIMIT } from '#services/constants.mjs';

import { isBareAnswer } from './intent.mjs';
import { isLidJid, isPhoneJid } from './platforms/whatsapp-jid.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { WhatsAppSender } from './platforms/whatsapp-inbound.mjs' */
/**
 * @import {
 *   ChannelRuntime,
 *   PlatformMessage,
 *   PlatformReaction,
 * } from './types.d.ts'
 */

/** WhatsApp has not said yet which accounts the numbers in People belong to. */
const UNCHECKED = Object.freeze({
  kind: 'messaging.unchecked_sender',
  alertTitle:
    'Could not check who sent a WhatsApp message, so it was ignored. If you know who wrote, have them send it again in a minute',
  text: 'WhatsApp has not said yet which accounts the phone numbers in People belong to. Vespiary keeps asking.',
});

/** The account belongs to no number in People. */
const UNKNOWN = Object.freeze({
  kind: 'messaging.unnamed_sender',
  alertTitle:
    'Ignored a WhatsApp message from an unknown account. If you know who wrote, create a link code for them under People',
  text: 'As far as WhatsApp says, no phone number in People belongs to the account that wrote. They have to send /link with the code in a private message.',
});

/** A longer text is no bare answer, and reading its start could take long. */
const ANSWER_CHARS = 100;

/**
 * Tells the owners that a WhatsApp message was ignored, at most once a day for
 * each channel and kind of alert.
 *
 * @param {Pick<ModuleContext, 'services' | 'clock'>} ctx - The event log and the time
 * @param {ChannelRuntime} runtime - The channel
 * @param {{ kind: string, alertTitle: string, text: string }} alert - What to
 * say; chat only gets the title
 * @returns {Promise<void>}
 */
const tellOwners = async ({ services, clock }, { id, config }, alert) => {
  const told = await services.eventsLog.list({
    types: ['alert'],
    subjectKind: 'channel',
    subjectId: id,
    limit: MAX_EVENT_LIST_LIMIT,
  });
  const since = clock.now() - DAY_MS;

  if (told.some(({ at, data }) => data.kind === alert.kind && at > since)) {
    return;
  }

  await services.eventsLog.append('alert', {
    subject: { kind: 'channel', id },
    data: { level: 'warn', subjectTitle: config.label || id, ...alert },
  });
};

/**
 * Picks the one id that names a WhatsApp sender who wrote from a LID with a
 * known phone number: the number, or the LID when only that is linked to a
 * person. If each is linked to somebody else, one of the links is out of date
 * and nobody is recognized: the owners are told, and the event is dropped.
 *
 * @param {Pick<ModuleContext, 'services' | 'clock'>} ctx - People, the event log and the time
 * @param {ChannelRuntime} runtime - The channel
 * @param {unknown} raw - What the platform emitted
 * @returns {Promise<unknown>} The event as the router takes it, with one id for
 * its sender, or null to drop it
 */
export const settleSender = async (ctx, runtime, raw) => {
  const event =
    /** @type {{ chatId?: string, sender?: WhatsAppSender } | null} */ (raw);

  if (!event?.sender?.lid && !event?.sender?.unchecked) {
    return raw;
  }

  const { lid, unchecked: _unchecked, ...sender } = event.sender;

  if (!lid) {
    return { ...event, sender };
  }

  const { people } = ctx.services;
  const byNumber = await people.findByIdentity('whatsapp', sender.platformId);
  const byLid = await people.findByIdentity('whatsapp', lid);

  if (byNumber && byLid && byNumber.id !== byLid.id) {
    await tellOwners(ctx, runtime, {
      kind: 'messaging.ambiguous_sender',
      alertTitle: `Ignored a WhatsApp message: its phone number belongs to ${byNumber.name}, its account to ${byLid.name}. Remove the outdated one under People`,
      text: 'The phone number and the account ID (LID) of the sender are linked to two people, for example because somebody took over a number.',
    });

    return null;
  }

  return {
    ...event,
    sender:
      byLid && !byNumber && !isPhoneJid(event.chatId)
        ? { ...sender, platformId: lid }
        : { ...sender, lid },
  };
};

/**
 * Whether somebody wrote to the bot: in a private chat it reads, or in the
 * group with a mention, a quote of the bot, a command or an answer.
 *
 * @param {ChannelRuntime} runtime - The channel
 * @param {PlatformMessage | PlatformReaction} inbound - What arrived
 * @returns {boolean} True when they may expect an answer
 */
const isForBot = ({ config }, inbound) => {
  if (inbound.chatKind === 'dm') {
    return config.dm;
  }

  if (!('text' in inbound)) {
    return false;
  }

  const { mentionsBot, quoted, text } = inbound;

  return Boolean(
    mentionsBot ||
    quoted?.fromBot ||
    text.trimStart().startsWith('/') ||
    (text.length <= ANSWER_CHARS && isBareAnswer(text))
  );
};

/**
 * Tells the owners that Vespiary ignored somebody who wrote from a LID nobody
 * linked, and that is no number's in People, or was not checked yet. It can be
 * a person they know.
 *
 * @param {Pick<ModuleContext, 'services' | 'clock'>} ctx - People, the event log and the time
 * @param {ChannelRuntime} runtime - The channel
 * @param {unknown} raw - What the platform emitted, once it was handled
 * @returns {Promise<void>}
 */
export const reportUnnamedSender = async (ctx, runtime, raw) => {
  const inbound =
    /** @type {(PlatformMessage | PlatformReaction) & { sender?: WhatsAppSender }} */ (
      raw
    );
  const id = inbound.sender?.platformId;

  if (
    runtime.config.platform !== 'whatsapp' ||
    !isLidJid(id) ||
    !isForBot(runtime, inbound)
  ) {
    return;
  }

  const person = await ctx.services.people.findByIdentity('whatsapp', id);

  if (person) {
    return;
  }

  await tellOwners(
    ctx,
    runtime,
    inbound.sender.unchecked ? UNCHECKED : UNKNOWN
  );
};
