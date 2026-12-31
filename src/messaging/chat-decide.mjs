/**
 * What an answer from chat may decide, and the record of it.
 */

import { can } from '#access/index.mjs';
import { approvalAction, refuseElsewhere } from '#access/sensitive.mjs';
import { forbidden, hasErrorCode } from '#core/errors.mjs';
import { isForOwners } from '#services/approval-decision.mjs';
import { isDecision } from '#services/decision-input.mjs';
import { proofKey } from '#services/identity-proofs.mjs';

import { privateLimit } from './approval-kinds.mjs';
import { assertChatApproves, shownOn } from './approval-message.mjs';
import { auditChat } from './chat-audit.mjs';
import { APPROVAL_SHOWN_NAMESPACE, WEB_CHANNEL_ID } from './constants.mjs';

/** @import { Approval, ApprovalDecision, Person } from '#services/types.d.ts' */
/** @import { ChannelRuntime, HubDeps } from './types.d.ts' */

/** @typedef {{runtime:ChannelRuntime, person:Person, account:string, chatKind?:string}} Answerer */

/**
 * @param {Pick<Answerer, 'runtime' | 'person'>} who - Channel and person
 * @returns {Omit<ApprovalDecision, 'approve'>} Who answers, as the approvals
 * service takes it
 */
export const answererOf = ({ runtime, person }) => ({
  by: person.name,
  principal: person.id,
  via: `${runtime.config.platform}:${runtime.id}`,
  roles: person.roles,
  permissions: person.permissions,
});

/**
 * Refuses an approval from a chat account that never sent a link code: whoever
 * typed it in may hold it.
 *
 * @param {Answerer} who - Channel, person and the account that answered
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN`
 */
const assertProven = ({ runtime, person, account }) => {
  const key = proofKey(runtime.config.platform, account);

  if (!person.provenIdentities.includes(key)) {
    throw forbidden(
      'this chat account is not proven, so it cannot approve. Make a link code on the dashboard under Profile (without a passkey, ask an owner for one) and send `/link <code>` from this account'
    );
  }
};

/**
 * Decides an approval for a person and records it, with what its message said.
 * A yes or 👍 is refused with E_FORBIDDEN from an account that is not proven,
 * and as `assertChatApproves` says.
 *
 * @param {HubDeps} deps - Services
 * @param {Answerer} who - Channel and person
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
  if (approve) {
    assertProven(who);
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
  // Read before deciding, which forgets it.
  const record = await deps.services.kv.get(
    APPROVAL_SHOWN_NAMESPACE,
    approval.id
  );

  await assertChatApproves(deps.services, approval, {
    approve,
    record,
    ...privateLimit(deps.hub.messagingSettings(), who.chatKind),
  });
  await deps.services.approvals.decide(approval.ref, {
    approve,
    ...answererOf(who),
  });
  await auditChat(deps, who, {
    action: approve ? 'approval.approve' : 'approval.deny',
    target: approval.ref,
    data: { approvalId: approval.id, shown: shownOn(record, who.runtime.id) },
  });
  who.runtime.stats.approvals += 1;
};

/**
 * @param {HubDeps} deps - Services
 * @param {Answerer} who - Channel and sender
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
