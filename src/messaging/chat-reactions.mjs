import { hasErrorCode } from '#core/errors.mjs';
import { listensTo } from '#services/permissions.mjs';

import { decide } from './chat-approvals.mjs';
import { recordInbound, verdictText } from './chat-utils.mjs';
import { THUMBS_DOWN, THUMBS_UP } from './constants.mjs';
import { baseEmoji } from './intent.mjs';
import { mayApprove, platformReactionSchema } from './model.mjs';

/**
 * @import {
 *   Approval,
 *   Platform as PersonPlatform,
 * } from '#services/types.d.ts'
 */
/**
 * @import {
 *   ChannelRuntime,
 *   PlatformReaction,
 *   RouterDeps,
 * } from './types.d.ts'
 */

/**
 * Validates a reaction and keeps it only when it can answer an approval: a 👍 or
 * 👎 where reactions are allowed.
 *
 * @param {RouterDeps} deps - Hub with the settings
 * @param {unknown} raw - What the platform emitted
 * @returns {{ reaction: PlatformReaction, approve: boolean } | null} The
 * reaction and its answer, or null
 */
const readReaction = ({ hub }, raw) => {
  const parsed = platformReactionSchema.safeParse(raw);

  if (!parsed.success) {
    return null;
  }

  const reaction = parsed.data;
  const emoji = baseEmoji(reaction.emoji);
  const { approvals } = hub.messagingSettings();
  const answers = emoji === THUMBS_UP || emoji === THUMBS_DOWN;
  const allowed =
    approvals.reactions && (reaction.chatKind !== 'dm' || approvals.inDm);

  return answers && allowed ? { reaction, approve: emoji === THUMBS_UP } : null;
};

/**
 * The open approval a reacted-to message announced.
 *
 * @param {RouterDeps} deps - Services, clock and logger
 * @param {ChannelRuntime} runtime - The channel
 * @param {string} messageId - The message reacted to
 * @returns {Promise<Approval | null>} The approval, or null when it is unknown
 * or no longer open
 */
const openApprovalFor = async (
  { services, clock, log },
  runtime,
  messageId
) => {
  const approval = await services.approvals.findByMessage(
    runtime.id,
    messageId
  );

  if (approval?.state === 'pending' && approval.expiresAt > clock.now()) {
    return approval;
  }

  log.debug(
    { channel: runtime.id, known: Boolean(approval) },
    'reaction ignored'
  );

  return null;
};

/**
 * Handles a 👍/👎 on an approval message: it decides the approval, under the same
 * rules as a written answer.
 *
 * @param {RouterDeps} deps - Router dependencies
 * @param {ChannelRuntime} runtime - The channel
 * @param {unknown} raw - What the platform emitted
 * @returns {Promise<void>}
 */
export const handleReaction = async (deps, runtime, raw) => {
  const read = readReaction(deps, raw);

  if (!read) {
    return;
  }

  const { reaction, approve } = read;
  const person = await deps.services.people.findByIdentity(
    /** @type {PersonPlatform} */ (runtime.config.platform),
    reaction.sender.platformId
  );

  if (
    !person ||
    !listensTo(person, { chatKind: reaction.chatKind, channelId: runtime.id })
  ) {
    runtime.stats.droppedUnknown += 1;

    return;
  }

  const approval = await openApprovalFor(deps, runtime, reaction.messageId);

  if (!approval) {
    return;
  }

  if (!mayApprove(person)) {
    deps.log.info(
      { channel: runtime.id, person: person.name },
      'reaction on an approval from a non-approver ignored'
    );

    return;
  }

  try {
    await decide(deps, { runtime, person }, approval, approve);
  } catch (error) {
    if (
      hasErrorCode(error, 'E_CONFLICT') ||
      hasErrorCode(error, 'E_FORBIDDEN')
    ) {
      return;
    }

    throw error;
  }

  await deps.hub.notifyNow({
    kind: approve ? 'approved' : 'rejected',
    text: verdictText(person, approval, approve),
    approvalId: approval.id,
    channel: runtime.id,
    recipientIds: [person.id],
  });
  await recordInbound(
    deps,
    { runtime, message: reaction },
    {
      handledAs: 'approval',
      person,
    }
  );
};
