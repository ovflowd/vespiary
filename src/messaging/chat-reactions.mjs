import { hasErrorCode } from '#core/errors.mjs';
import { listensTo } from '#services/permissions.mjs';

import { decide } from './chat-approvals.mjs';
import { notOpen, recordInbound, verdictText } from './chat-utils.mjs';
import { THUMBS_DOWN, THUMBS_UP } from './constants.mjs';
import { baseEmoji } from './intent.mjs';
import { mayApprove, platformReactionSchema } from './model.mjs';

/**
 * @import {
 *   Approval,
 *   Person,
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
 * 👎 where reactions are allowed and the channel takes messages.
 *
 * @param {RouterDeps} deps - Hub with the settings
 * @param {ChannelRuntime} runtime - The channel
 * @param {unknown} raw - What the platform emitted
 * @returns {{ reaction: PlatformReaction, approve: boolean } | null} The
 * reaction and its answer, or null
 */
const readReaction = ({ hub }, { config }, raw) => {
  const parsed = platformReactionSchema.safeParse(raw);

  if (!parsed.success) {
    return null;
  }

  const reaction = parsed.data;
  const emoji = baseEmoji(reaction.emoji);
  const { approvals } = hub.messagingSettings();
  const answers = emoji === THUMBS_UP || emoji === THUMBS_DOWN;
  const allowed =
    approvals.reactions &&
    (reaction.chatKind !== 'dm' || (config.dm && approvals.inDm));

  return answers && allowed ? { reaction, approve: emoji === THUMBS_UP } : null;
};

/**
 * Decides an approval by a reaction, or says why it did not.
 *
 * @param {RouterDeps} deps - Router dependencies
 * @param {{ runtime: ChannelRuntime, person: Person }} who - Channel and person
 * @param {Approval} approval - The approval the message announced
 * @param {boolean} approve - Their answer
 * @returns {Promise<string | null>} Null when it decided, else why not, empty
 * when the approval already ended that way
 */
const decideOrExplain = async (deps, who, approval, approve) => {
  if (approval.state !== 'pending' || approval.expiresAt <= deps.clock.now()) {
    return approval.state === (approve ? 'approved' : 'denied')
      ? ''
      : notOpen(approval);
  }

  try {
    await decide(deps, who, approval, approve);
  } catch (error) {
    if (hasErrorCode(error, 'E_FORBIDDEN')) {
      return `Not decided: ${/** @type {Error} */ (error).message}.`;
    }
    if (hasErrorCode(error, 'E_CONFLICT')) {
      return '';
    }

    throw error;
  }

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
  const read = readReaction(deps, runtime, raw);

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

  const approval = await deps.services.approvals.findByMessage(
    runtime.id,
    reaction.messageId
  );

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

  const target = {
    approvalId: approval.id,
    channel: runtime.id,
    recipientIds: [person.id],
  };
  const who = { runtime, person };
  const refused = await decideOrExplain(deps, who, approval, approve);

  if (refused !== null) {
    if (refused) {
      await deps.hub.notifyNow({ ...target, kind: 'info', text: refused });
    }

    return;
  }

  await deps.hub.notifyNow({
    ...target,
    kind: approve ? 'approved' : 'rejected',
    text: verdictText(person, approval, approve),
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
