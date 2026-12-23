import { can, projectResource } from '#access/index.mjs';
import { forbidden, hasErrorCode } from '#core/errors.mjs';
import { isDecision } from '#services/decision-input.mjs';
import { effectivePermissions } from '#services/permissions.mjs';

import { approvableInChat } from './approval-notices.mjs';
import {
  acknowledge,
  auditChat,
  notOpen,
  recordInbound,
  replyTo,
  verdictText,
} from './chat-utils.mjs';
import { THUMBS_DOWN, THUMBS_UP, WEB_CHANNEL_ID } from './constants.mjs';
import { isBareAnswer, parseApprovalAnswer } from './intent.mjs';
import { mayApprove } from './model.mjs';

/** @import { Approval, Person } from '#services/types.d.ts' */
/** @import { ChannelRuntime, Command, HubDeps, Inbound } from './types.d.ts' */

/**
 * @typedef {object} Answer
 * @property {boolean} explicit - Written as `/approve` or `/deny`
 * @property {boolean} approve - Yes or no
 * @property {string[]} candidates - Refs it names, the most likely first
 * @property {Approval | null} quoted - The approval the quoted message
 * announced, by its recorded binding
 */

/**
 * Reads whether a message answers an approval, from a command or from its text.
 *
 * @param {string} text - Message text
 * @param {Command | null} command - Its parsed command, if any
 * @returns {Omit<Answer, 'quoted'> | null} The answer, or null for ordinary
 * text
 */
const readAnswer = (text, command) => {
  if (command?.name === 'approve' || command?.name === 'deny') {
    return {
      explicit: true,
      approve: command.name === 'approve',
      candidates: command.args.map(arg => arg.toUpperCase()),
    };
  }

  const answer = parseApprovalAnswer(text);

  if (!answer.intent) {
    return null;
  }

  return {
    explicit: false,
    approve: answer.intent === 'yes',
    candidates: answer.candidates,
  };
};

/**
 * Finds the first ref that names any approval, open or not.
 *
 * @param {HubDeps} deps - Services
 * @param {string[]} refs - Candidate refs
 * @returns {Promise<Approval | null>} The approval, or null when none is known
 */
const firstKnown = async ({ services }, refs) => {
  for (const ref of refs) {
    try {
      return await services.approvals.get(ref);
    } catch (error) {
      if (!hasErrorCode(error, 'E_NOT_FOUND')) {
        throw error;
      }
    }
  }

  return null;
};

/**
 * Decides an approval for a person and records it. A write back whose change
 * list, or a command, that chat could not show in full is approved only where
 * it can be read, so a yes or a 👍 here is refused with E_FORBIDDEN.
 *
 * @param {HubDeps} deps - Services
 * @param {{ runtime: ChannelRuntime, person: Person }} who - Channel and person
 * @param {Approval} approval - The approval
 * @param {boolean} approve - Their answer
 * @returns {Promise<void>}
 */
export const decide = async (deps, who, approval, approve) => {
  if (isDecision(approval)) {
    throw forbidden('Choose an option on the dashboard’s Approvals page');
  }
  if (who.runtime.id === WEB_CHANNEL_ID) {
    throw forbidden('Open the Approvals page to approve or deny this request');
  }
  if (approve && !approvableInChat(approval)) {
    throw forbidden(
      `${approval.ref} holds more than a chat message shows; read it on the dashboard's Approvals page or with \`vespiary approvals show ${approval.ref}\`, then approve it there or with \`vespiary approvals approve ${approval.ref}\``
    );
  }

  await deps.services.approvals.decide(approval.ref, {
    approve,
    by: who.person.name,
    principal: who.person.id,
    via: `${who.runtime.config.platform}:${who.runtime.id}`,
    roles: who.person.roles,
    permissions: who.person.permissions,
  });
  await auditChat(deps, who, {
    action: approve ? 'approval.approve' : 'approval.deny',
    target: approval.ref,
    data: { approvalId: approval.id },
  });
  who.runtime.stats.approvals += 1;
};

/**
 * A private answer must not confirm refs outside the sender's projects.
 *
 * @param {HubDeps} deps - Services
 * @param {Inbound & {person: Person}} inbound - Sender and channel
 * @param {Approval | null | undefined} approval - The referenced approval
 * @returns {Promise<boolean>} Whether this chat may reveal the ref
 */
const canReveal = async ({ services }, { message, person }, approval) => {
  if (!approval) {
    return false;
  }
  if (
    message.chatKind !== 'dm' ||
    effectivePermissions(person).projects === null
  ) {
    return true;
  }
  const project = await services.approvals.projectOf(approval);
  return can(person, 'job.approve', projectResource(project));
};

/**
 * Keep a private receipt scoped to the approval's current project.
 * @param {HubDeps['services']} services - Approval lookups
 * @param {Approval} approval - Decision being acknowledged
 * @returns {Promise<import('./types.d.ts').ReplyOptions>} Receipt visibility
 */
const approvalReply = async (services, approval) => {
  const project = await services.approvals.projectOf(approval);
  return {
    visibility: {
      requiredPermission: 'job.approve',
      projectId: project?.id ?? approval.jobId ?? undefined,
    },
  };
};

/**
 * Explains an answer that matched no pending approval, when it is clearly meant
 * as one.
 *
 * @param {HubDeps} deps - Services and hub
 * @param {Inbound & {person: Person}} inbound - Channel, sender and message
 * @param {Answer} answer - The answer
 * @returns {Promise<boolean>} True when it was explained, false when the text
 * was ordinary
 */
const explainMissing = async (deps, inbound, answer) => {
  let known = answer.quoted;

  if (!known) {
    known = await firstKnown(deps, answer.candidates);
  }

  const visible = await canReveal(deps, inbound, known);
  if (known && visible) {
    const options = await approvalReply(deps.services, known);
    await replyTo(deps, inbound, notOpen(known), options);

    return true;
  }

  if (!answer.explicit && !isBareAnswer(inbound.message.text)) {
    return false;
  }

  await replyTo(
    deps,
    inbound,
    `There is no pending approval \`${answer.candidates[0]}\`.`
  );

  return true;
};

/**
 * Explains why this person cannot answer here, if they cannot.
 *
 * @param {HubDeps} deps - Hub with the settings
 * @param {Inbound} inbound - Channel and message
 * @param {Person} person - The sender
 * @returns {string | null} The refusal, or null when they may answer
 */
const refusal = ({ hub }, { message, runtime }, person) => {
  if (runtime.id === WEB_CHANNEL_ID) {
    return 'Open the Approvals page to approve or deny this request.';
  }
  if (message.chatKind === 'dm' && !hub.messagingSettings().approvals.inDm) {
    return 'Approvals are answered in the group, not in a private chat.';
  }

  return mayApprove(person) ? null : 'You may not answer approvals.';
};

/**
 * Decides the approval and acknowledges the answer in the chat.
 *
 * @param {HubDeps} deps - Services and hub
 * @param {Inbound & { person: Person }} answered - Channel, message and sender
 * @param {Approval} target - The approval answered
 * @param {boolean} approve - The answer
 * @returns {Promise<void>}
 */
const applyAnswer = async (deps, answered, target, approve) => {
  const { runtime, message, person } = answered;
  const options = await approvalReply(deps.services, target);

  try {
    await decide(deps, { runtime, person }, target, approve);
  } catch (error) {
    if (hasErrorCode(error, 'E_FORBIDDEN')) {
      await replyTo(
        deps,
        answered,
        `Not decided: ${/** @type {Error} */ (error).message}.`,
        options
      );

      return;
    }

    if (!hasErrorCode(error, 'E_CONFLICT')) {
      throw error;
    }

    await replyTo(deps, answered, notOpen(target), options);

    return;
  }

  const fallback = verdictText(person, target, approve);

  if (deps.hub.messagingSettings().approvals.reactions) {
    await acknowledge(deps, answered, approve ? THUMBS_UP : THUMBS_DOWN, {
      text: fallback,
      options,
    });
  } else {
    await replyTo(deps, answered, fallback, {
      ...options,
      kind: approve ? 'approved' : 'rejected',
      header: true,
    });
  }

  await recordInbound(
    deps,
    { runtime, message },
    { handledAs: 'approval', person }
  );
};

/**
 * Handles "yes K7Q2", "/approve K7Q2", or yes/no quoting the approval message.
 *
 * @param {HubDeps} deps - Services and hub
 * @param {Inbound & { person: Person }} inbound - Channel, message and sender
 * @param {Command | null} command - The message's parsed command, if any
 * @returns {Promise<boolean>} True for an attempt at an answer (decided or
 * explained), false for ordinary text
 */
export const tryApproval = async (deps, inbound, command) => {
  const { runtime, message, person } = inbound;
  const read = readAnswer(message.text, command);

  if (!read) {
    return false;
  }

  /** @type {Approval | null} */
  let quoted = null;

  if (message.quoted) {
    quoted = await deps.services.approvals.findByMessage(
      runtime.id,
      message.quoted.messageId
    );
  }

  if (read.candidates.length === 0 && !quoted) {
    if (read.explicit) {
      await replyTo(deps, inbound, `Usage: \`/${command?.name} <ref>\``);
    }

    return read.explicit;
  }

  const pending = await deps.services.approvals.pending();
  const byRef = new Map(pending.map(approval => [approval.ref, approval]));
  const target =
    read.candidates.map(ref => byRef.get(ref)).find(Boolean) ??
    (quoted ? byRef.get(quoted.ref) : undefined);

  const visible = await canReveal(deps, inbound, target);
  if (!target || !visible) {
    return explainMissing(deps, inbound, { ...read, quoted });
  }

  const refused = refusal(deps, inbound, person);

  if (refused) {
    await replyTo(deps, inbound, refused);

    return true;
  }

  await applyAnswer(deps, inbound, target, read.approve);

  return true;
};
