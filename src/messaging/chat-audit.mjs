/** @import { Person } from '#services/types.d.ts' */
/** @import { ChannelRuntime, HubDeps, PlatformMessage, PlatformReaction } from './types.d.ts' */

/**
 * Records how an inbound message was handled, for the dashboard's channel
 * history.
 *
 * @param {HubDeps} deps - Services
 * @param
 * {{ runtime: ChannelRuntime, message: PlatformMessage | PlatformReaction }}
 * inbound - Channel and message
 * @param {{ handledAs: string, person: Person | null }} outcome - What it was,
 * and who sent it
 * @returns {Promise<void>}
 */
export const recordInbound = async (
  { services },
  { runtime, message },
  { handledAs, person }
) => {
  await services.eventsLog.append('messaging.inbound', {
    subject: { kind: 'channel', id: runtime.id },
    data: {
      channelId: runtime.id,
      platform: runtime.config.platform,
      chatKind: message.chatKind,
      messageId: message.messageId,
      personId: person?.id ?? null,
      handledAs,
    },
  });
};

/**
 * Records a chat action of a known person in the audit log.
 *
 * @param {HubDeps} deps - Services
 * @param {{ runtime: ChannelRuntime, person: Person }} who - Channel and person
 * @param
 * {{ action: string, target: string | null, data: Record<string, unknown> }}
 * entry - What happened
 * @returns {Promise<void>}
 */
export const auditChat = async ({ services }, { runtime, person }, entry) => {
  await services.audit.record({
    actor: `chat:${person.name}`,
    actorPersonId: person.id,
    via: runtime.config.platform,
    action: entry.action,
    target: entry.target,
    data: { channelId: runtime.id, ...entry.data },
  });
};
