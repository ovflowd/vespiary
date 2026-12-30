import { can, projectResource } from '#access/index.mjs';
import { approvalAction, refuseElsewhere } from '#access/sensitive.mjs';
import { forbidden, hasErrorCode } from '#core/errors.mjs';
import { isForOwners } from '#services/approval-decision.mjs';
import { lacksChange } from '#services/approval-input.mjs';
import { isDecision } from '#services/decision-input.mjs';
import { effectivePermissions } from '#services/permissions.mjs';

import { approvableInChat } from './approval-notices.mjs';
import { notClear, notOpen, stillOpen, verdictText } from './approval-text.mjs';
import { auditChat, recordInbound } from './chat-audit.mjs';
import { acknowledge, replyTo } from './chat-replies.mjs';
import {
  DM_CONTEXT_NAMESPACE,
  THUMBS_DOWN,
  THUMBS_UP,
  WEB_CHANNEL_ID,
} from './constants.mjs';
import { isBareAnswer } from './intent.mjs';
import { mayApprove } from './model.mjs';

/** @import { Approval, ApprovalDecision, Person } from '#services/types.d.ts' */
/**
 * @import {
 *   ChannelRuntime,
 *   HubDeps,
 *   Inbound,
 *   ReplyOptions,
 * } from './types.d.ts'
 */
/** @import { ApprovalAnswer } from './intent.mjs' */

/** @typedef {ApprovalAnswer & { quoted: Approval | null }} Answer */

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
 * @param {{ runtime: ChannelRuntime, person: Person }} who - Channel and person
 * @returns {Omit<ApprovalDecision, 'approve'>} Who answers, as the approvals
 * service takes it
 */
const answererOf = ({ runtime, person }) => ({
  by: person.name,
  principal: person.id,
  via: `${runtime.config.platform}:${runtime.id}`,
  roles: person.roles,
  permissions: person.permissions,
});

/**
 * Decides an approval for a person and records it. A write back whose change
 * list, a command, an edit, or a tool call, that chat could not show in full is
 * approved only where it can be read, so a yes or a 👍 here is refused with
 * E_FORBIDDEN. So is one that needs a passkey, which chat cannot ask for:
 * whoever runs the bot could show something harmless here for it. That refusal
 * names only the ref: an agent's words could bring a link of their own to where
 * the passkey is asked.
 *
 * @param {HubDeps} deps - Services
 * @param {{ runtime: ChannelRuntime, person: Person }} who - Channel and person
 * @param {Approval} approval - The approval
 * @param {boolean} approve - Their answer
 * @returns {Promise<void>}
 */
const decide = async (deps, who, approval, approve) => {
  if (isDecision(approval)) {
    throw forbidden('Choose an option on the dashboard’s Approvals page');
  }
  if (who.runtime.id === WEB_CHANNEL_ID) {
    throw forbidden('Open the Approvals page to approve or deny this request');
  }

  const owner = can(who.person, 'instance.owner');

  if (isForOwners(approval) && !owner) {
    throw forbidden('Only owners can decide this approval');
  }

  const sensitive = approvalAction(approval, { approve, owner });

  if (sensitive) {
    await refuseElsewhere(deps.services, {
      ...sensitive,
      sentence: `Approve ${approval.ref}`,
    });
  }
  // An edit without its change is refused by the decision itself, everywhere.
  if (approve && !lacksChange(approval) && !approvableInChat(approval)) {
    throw forbidden(
      `${approval.ref} holds more than a chat message shows; read it on the dashboard's Approvals page or with \`vespiary approvals show ${approval.ref}\`, then approve it there or with \`vespiary approvals approve ${approval.ref}\``
    );
  }

  await deps.services.approvals.decide(approval.ref, {
    approve,
    ...answererOf(who),
  });
  await auditChat(deps, who, {
    action: approve ? 'approval.approve' : 'approval.deny',
    target: approval.ref,
    data: { approvalId: approval.id },
  });
  who.runtime.stats.approvals += 1;
};

/**
 * @param {HubDeps} deps - Services
 * @param {{ runtime: ChannelRuntime, person: Person }} who - Channel and sender
 * @param {Approval} approval - The approval being answered
 * @param {boolean} approve - Their answer
 * @returns {Promise<string | null>} Null on success, a refusal on denial of
 * permission, or an empty string on conflict. Only written replies explain conflicts.
 */
export const tryDecide = async (deps, who, approval, approve) => {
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
 * Only reveal refs within the sender's projects, even in a group chat.
 *
 * @param {HubDeps} deps - Services
 * @param {{ person: Person }} inbound - The sender
 * @param {Approval | null | undefined} approval - The referenced approval
 * @returns {Promise<boolean>} Whether the sender may hear of the ref
 */
const canReveal = async ({ services }, { person }, approval) => {
  if (!approval) {
    return false;
  }
  if (effectivePermissions(person).projects === null) {
    return true;
  }
  const project = await services.approvals.projectOf(approval);
  return can(person, 'job.approve', projectResource(project));
};

/**
 * Keep a private receipt scoped to the approval's current project. Whoever
 * decides in other projects and only looks in this one is told so; anyone
 * who decides nowhere hears nothing of it, as ever.
 * @param {HubDeps['services']} services - Approval lookups
 * @param {Person} person - Who answered
 * @param {Approval} approval - Decision being acknowledged
 * @returns {Promise<ReplyOptions>} Receipt visibility
 */
const approvalReply = async (services, person, approval) => {
  const project = await services.approvals.projectOf(approval);
  const elsewhere =
    mayApprove(person) && !can(person, 'job.approve', projectResource(project));
  return {
    visibility: {
      requiredPermission: elsewhere ? 'job.view' : 'job.approve',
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
 * @param {string} [more] - What else to say when the ref names no approval
 * @returns {Promise<boolean>} True when it was explained, false when the text
 * was ordinary
 */
const explainMissing = async (deps, inbound, answer, more = '') => {
  let known = answer.quoted;

  if (!known) {
    known = await firstKnown(deps, answer.candidates);
  }

  const visible = await canReveal(deps, inbound, known);
  if (known && visible) {
    const options = await approvalReply(deps.services, inbound.person, known);
    await replyTo(deps, inbound, notOpen(known), options);

    return true;
  }

  if (!answer.command && !isBareAnswer(answer)) {
    return false;
  }

  await replyTo(
    deps,
    inbound,
    `There is no pending approval \`${answer.candidates[0]}\`.${more}`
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
 * The approvals this chat may name. The others count as unknown everywhere, so
 * no answer tells that they exist.
 *
 * @param {HubDeps} deps - Services
 * @param {Inbound & { person: Person }} inbound - Sender and channel
 * @param {Approval[]} approvals - The approvals
 * @returns {Promise<Approval[]>} Those the sender may hear of, each once
 */
const visibleOf = async (deps, inbound, approvals) => {
  /** @type {Set<Approval>} */
  const visible = new Set();

  for (const approval of approvals) {
    const may = await canReveal(deps, inbound, approval);

    if (may) {
      visible.add(approval);
    }
  }

  return [...visible];
};

/**
 * The approval that the quoted message announced, by its recorded binding.
 *
 * @param {HubDeps} deps - Services
 * @param {Inbound} inbound - Channel and message
 * @returns {Promise<Approval | null>} The approval, open or not, or null
 */
const quotedApproval = async ({ services }, { runtime, message }) =>
  message.quoted
    ? services.approvals.findByMessage(runtime.id, message.quoted.messageId)
    : null;

/**
 * Whether an answer decides an approval. A yes does only when it says nothing
 * else: a sentence can ask, refuse or make an exception. A no may give its
 * reason behind it, since denying the one approval it names runs nothing.
 * Neither does when the ref typed and the message quoted are about different
 * approvals.
 *
 * @param {Answer} answer - The answer
 * @param {Approval[]} about - The open approvals it names or quotes
 * @returns {boolean} True when it decides the one it is about
 */
const isClear = ({ intent, bare, candidates, quoted }, [target, other]) => {
  if (!target || other || (quoted && quoted.ref !== target.ref)) {
    return false;
  }

  return bare
    ? candidates.every(candidate => candidate === target.ref)
    : intent === 'no' && candidates.includes(target.ref);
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
  const options = await approvalReply(deps.services, person, target);

  const refused = await tryDecide(deps, { runtime, person }, target, approve);

  if (refused !== null) {
    await replyTo(deps, answered, refused || notOpen(target), options);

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
    });
  }

  await recordInbound(
    deps,
    { runtime, message },
    { handledAs: 'approval', person }
  );
};

/**
 * @param {HubDeps} deps - Services
 * @param {{ runtime: ChannelRuntime, person: Person }} who - Channel and sender
 * @param {Approval} approval - What they dismiss
 * @returns {Promise<string | null>} Null once closed, else why not
 */
const tryDismiss = async (deps, who, approval) => {
  try {
    await deps.services.approvals.dismiss(approval.id, answererOf(who));
  } catch (error) {
    if (hasErrorCode(error, 'E_FORBIDDEN')) {
      return `Not dismissed: ${/** @type {Error} */ (error).message}.`;
    }
    if (hasErrorCode(error, 'E_CONFLICT')) {
      return notOpen(approval);
    }
    throw error;
  }

  return null;
};

/**
 * Closes the one approval a `dismiss` names or quotes, which approves nothing.
 * A landing request is dismissed on the dashboard, which checks who may.
 *
 * @param {HubDeps} deps - Services and hub
 * @param {Inbound & { person: Person }} inbound - Channel, message and sender
 * @param {Approval[]} about - The open approvals it names or quotes
 * @returns {Promise<void>}
 */
const applyDismiss = async (deps, inbound, about) => {
  const { runtime, message, person } = inbound;
  const [target, other] = /** @type {[Approval, Approval?]} */ (about);
  if (other) {
    await replyTo(
      deps,
      inbound,
      'Not dismissed: name one approval, as `dismiss <ref>`.'
    );
    return;
  }
  const options = await approvalReply(deps.services, person, target);
  if (isDecision(target) && target.detail.landing) {
    await replyTo(
      deps,
      inbound,
      `Not dismissed: \`${target.ref}\` is a landing request. Dismiss it on the dashboard's Approvals page.`,
      options
    );
    return;
  }
  const failed = await tryDismiss(deps, { runtime, person }, target);
  if (failed) {
    await replyTo(deps, inbound, failed, options);
    return;
  }
  await auditChat(
    deps,
    { runtime, person },
    {
      action: 'approval.dismiss',
      target: target.ref,
      data: { approvalId: target.id },
    }
  );
  await replyTo(
    deps,
    inbound,
    `${person.name} dismissed ref \`${target.ref}\`. Nothing was approved.`,
    options
  );
  await recordInbound(
    deps,
    { runtime, message },
    { handledAs: 'approval', person }
  );
};

/**
 * Tells someone who may not answer here why, or closes what they dismiss.
 *
 * @param {HubDeps} deps - Services and hub
 * @param {Inbound & { person: Person }} inbound - Channel, message and sender
 * @param {ApprovalAnswer} parsed - The parsed reply
 * @param {Approval[]} about - The open approvals it names or quotes
 * @returns {Promise<boolean>} True when nothing is left to do
 */
const refusedOrDismissed = async (deps, inbound, { intent }, about) => {
  const refused = refusal(deps, inbound, inbound.person);
  if (refused) {
    await replyTo(deps, inbound, refused);

    return true;
  }
  if (intent !== 'dismiss') {
    return false;
  }
  await applyDismiss(deps, inbound, about);

  return true;
};

/**
 * Handles "yes K7Q2", "/approve K7Q2", or yes/no quoting the approval message.
 * An answer that is not clear decides nothing and says how to give one.
 *
 * @param {HubDeps} deps - Services and hub
 * @param {Inbound & { person: Person }} inbound - Channel, message and sender
 * @param {ApprovalAnswer} parsed - The parsed reply
 * @returns {Promise<boolean>} True for an attempt at an answer (decided or
 * explained), false for ordinary text
 */
export const tryApproval = async (deps, inbound, parsed) => {
  if (!parsed.intent) {
    return false;
  }

  const quoted = await quotedApproval(deps, inbound);

  if (parsed.candidates.length === 0 && !quoted) {
    if (parsed.command) {
      await replyTo(deps, inbound, `Usage: \`/${parsed.command} <ref>\``);
    }

    return Boolean(parsed.command);
  }

  const pending = await deps.services.approvals.pending();
  const byRef = new Map(pending.map(approval => [approval.ref, approval]));
  const answer = { ...parsed, quoted };
  const refs = quoted ? [...parsed.candidates, quoted.ref] : parsed.candidates;
  const about = await visibleOf(
    deps,
    inbound,
    refs.flatMap(ref => byRef.get(ref) ?? [])
  );
  const [target] = about;

  if (!target) {
    return explainMissing(deps, inbound, answer);
  }

  const settled = await refusedOrDismissed(deps, inbound, parsed, about);

  if (settled) {
    return true;
  }

  // It quotes one approval and names another that is not open: a yes to copy
  // for the quoted one could approve what they did not mean.
  if (parsed.candidates.length > 0 && !parsed.candidates.includes(target.ref)) {
    const explained = await explainMissing(
      deps,
      inbound,
      { ...answer, quoted: null },
      ' The message you replied to says how to answer it.'
    );

    if (explained) {
      return true;
    }
  }

  // A decision has options, so any yes or no to it gets told where they are.
  if (!isDecision(target) && !isClear(answer, about)) {
    const options = await approvalReply(deps.services, inbound.person, target);
    const text = notClear(about, approvableInChat(target));
    await replyTo(deps, inbound, text, options);

    return true;
  }

  await applyAnswer(deps, inbound, target, parsed.intent === 'yes');

  return true;
};

/**
 * An open approval that came in after the orchestrator last wrote to this person
 * here. A bare yes to nothing may be meant for it; without one it answers the
 * orchestrator.
 *
 * @param {HubDeps} deps - Services
 * @param {Inbound & { person: Person }} inbound - A private message
 * @param {Approval[]} open - The open approvals
 * @returns {Promise<Approval | undefined>} One the person may see, if any
 */
const askedLast = async (deps, inbound, open) => {
  const { runtime, person } = inbound;
  const written = await deps.services.kv.get(
    DM_CONTEXT_NAMESPACE,
    `${runtime.id}:${person.id}`
  );

  for (const approval of open) {
    if (approval.createdAt > Number(written?.at ?? 0)) {
      const visible = await canReveal(deps, inbound, approval);

      if (visible) {
        return approval;
      }
    }
  }

  return undefined;
};

/**
 * Tells someone who may approve that their message answered no approval, when
 * it may have been meant to: it replies to the approval's message ("yeah do it",
 * a voice note), names the approval ("sure K7Q2"), or is a bare yes or no to
 * nothing. The message goes on as ordinary text.
 *
 * @param {HubDeps} deps - Services and hub
 * @param {Inbound & { person: Person }} inbound - Channel, message and sender
 * @param {ApprovalAnswer} answer - The parsed reply
 * @param {boolean} addressed - Whether the message is for the bot; another one
 * is explained only when it comes close to an answer
 * @returns {Promise<void>}
 */
export const explainUnanswered = async (deps, inbound, answer, addressed) => {
  const { message, person } = inbound;
  const { bare, candidates, near } = answer;

  if (!(addressed || near) || refusal(deps, inbound, person)) {
    return;
  }

  const quoted = await quotedApproval(deps, inbound);
  const toNothing = bare && !message.quoted && message.chatKind === 'dm';

  if (!quoted && !toNothing && candidates.length === 0) {
    return;
  }

  const pending = await deps.services.approvals.pending();
  const open = pending.filter(approval => !isDecision(approval));
  const meant = await visibleOf(
    deps,
    inbound,
    open.filter(({ ref }) => ref === quoted?.ref || candidates.includes(ref))
  );
  /** @type {Approval | undefined} */
  let target = meant[0];

  if (!target && toNothing) {
    target = await askedLast(deps, inbound, open);
  }

  if (target) {
    const options = await approvalReply(deps.services, person, target);
    await replyTo(deps, inbound, stillOpen(meant), options);
  }
};
