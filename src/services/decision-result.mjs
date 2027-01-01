import { can } from '#access/index.mjs';
import { conflict, forbidden, invalid } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { personPrincipal, record } from './audit.mjs';
import {
  decisionAnswer,
  isDecision,
  isReviewAction,
  needsNote,
  opensOwnerDialog,
} from './decision-input.mjs';
import {
  assertReviewStopScope,
  decisionDetail,
  lockReviewSeries,
  workRoot,
} from './decisions.mjs';

/** @import { DecisionOption } from './decision-types.d.ts' */
/** @import { Approval, ApprovalDecision, ApprovalsDeps } from './types.d.ts' */

/** @param {Approval} approval - Pending approval
 * @param {ApprovalDecision} decision - Authenticated human response
 * @returns {{ clarify: boolean, note: string | undefined, option: string } |
 * null} The validated answer, or null for plain approvals.
 */
export const choiceOf = (approval, decision) => {
  if (!isDecision(approval)) {
    if (decision.option !== undefined || decision.note !== undefined) {
      throw invalid('Only decision requests accept an option or note');
    }
    return null;
  }
  const answer = parseInput(
    decisionAnswer,
    {
      option: decision.option,
      note: decision.note,
    },
    'decision answer'
  );
  const selected = decisionDetail(approval).options.find(
    o => o.label === answer.option
  );
  if (!decision.approve || !selected) {
    throw invalid('Choose one of the decision options');
  }
  const { action } = selected;
  authorizeAction(action, decision);
  const clarify = action?.type === 'request_clarification';
  if (needsNote(selected) && !answer.note) {
    throw invalid(
      clarify
        ? 'Add a note asking the requester what needs clarification'
        : `Add a note: “${selected.label}” sends it as your answer`
    );
  }
  return {
    ...answer,
    clarify,
    note: answer.note && scrubText(answer.note, Infinity),
  };
};

/** @param {DecisionOption['action']} action - Selected action
 * @param {ApprovalDecision} decision - Authenticated human response */
const authorizeAction = (action, decision) => {
  // For a token, only `answerDecision` says so, once it checked the work.
  if (
    action?.type === 'land' &&
    !(decision.passkeyConfirmed && ['web', 'token'].includes(decision.via))
  ) {
    throw forbidden('Use your passkey on the dashboard for landing decisions');
  }
  if (
    action?.type === 'add_checks' &&
    (!decision.passkeyConfirmed ||
      decision.via !== 'web' ||
      !can(decision, 'instance.owner'))
  ) {
    throw forbidden('Only an owner can add checks, with their passkey');
  }
  if (
    opensOwnerDialog(action) &&
    (decision.via !== 'web' ||
      !can(decision, 'decision.authorize') ||
      !personPrincipal(decision.principal))
  ) {
    throw forbidden(
      'Choose this option in the dashboard to open the owner dialog'
    );
  }
};

/**
 * Verify the effect of an owner workflow before recording its decision.
 * @param {ApprovalsDeps} deps - Transaction and target services
 * @param {Approval} approval - Decision
 * @param {DecisionOption['action']} action - Selected action
 * @param {string} person - Authenticated owner id
 */
const verifyWorkflow = async (deps, approval, action, person) => {
  if (action?.type === 'accept_terms') {
    const accepted = await deps.verifyTerms(
      action.integration,
      person,
      approval.createdAt
    );
    if (!accepted) {
      throw conflict('Complete the terms review for this integration first');
    }
  }
  if (action?.type === 'reauthorize') {
    const account = await deps.store.get(
      `SELECT secret_id, credential_revision, last_verified_at FROM accounts WHERE id = ?${forUpdate(deps.store)}`,
      [action.connection]
    );
    if (!account) {
      throw conflict('Complete the credential workflow for this account first');
    }
    const receipts = await deps.store.all(
      `SELECT action, data FROM audit WHERE target = ? AND actor_person_id = ? AND via = 'web'
       AND at >= ? AND action IN ('account.credential.replace', 'account.login.finish')`,
      [action.connection, person, approval.createdAt]
    );
    const verified = receipts.some(
      row =>
        (row.action === 'account.login.finish' &&
          Number(account.last_verified_at) >= approval.createdAt) ||
        (account.secret_id &&
          fromJson(row.data, {}).revision === account.credential_revision)
    );
    if (!verified) {
      throw conflict('Complete the credential workflow for this account first');
    }
  }
  if (action?.type === 'connect_channel') {
    const saved = await deps.store.all(
      `SELECT target, data FROM audit WHERE action = ? AND actor_person_id = ? AND via = 'web' AND at >= ?`,
      [
        `messaging.channel.${action.channel ? 'update' : 'create'}`,
        person,
        approval.createdAt,
      ]
    );
    if (
      !saved.some(row =>
        action.channel
          ? row.target === action.channel
          : fromJson(row.data, {}).platform === action.platform
      )
    ) {
      throw conflict('Save the channel in its form first');
    }
  }
};

/** @param {ApprovalsDeps} deps - Queue and transaction
 * @param {Approval} approval - Decision
 * @param {DecisionOption['action']} action - Selected action
 * @param {{by: string, mayChangeAccount: boolean, reviewSeriesId?: string|null}} actor - Decider and bound review series */
const enact = async (
  deps,
  approval,
  action,
  { by, mayChangeAccount, reviewSeriesId }
) => {
  if (isReviewAction(action)) {
    let root = reviewSeriesId;
    if (!root) {
      root = await workRoot(deps, action.workItem);
    }
    await lockReviewSeries(deps, root);
    if (action.type === 'extend_review_cap') {
      await deps.store.run(
        `INSERT INTO review_extensions (job_id, rounds) VALUES (?, 1)
        ON CONFLICT (job_id) DO UPDATE SET rounds = review_extensions.rounds + 1, cancelled_at = NULL`,
        [root]
      );
    } else {
      await assertReviewStopScope(deps, root);
      await deps.store.run(
        `INSERT INTO review_extensions (job_id, rounds, cancelled_at) VALUES (?, 0, ?)
        ON CONFLICT (job_id) DO UPDATE SET cancelled_at = excluded.cancelled_at`,
        [root, deps.clock.now()]
      );
    }
  } else if (action?.type === 'cancel') {
    await deps.queue.cancel(action.job, {
      by,
      reason: `Decision ${approval.ref}`,
    });
  } else if (action?.type === 'resume') {
    await deps.queue.resume(action.job, { by });
  } else if (action?.type === 'set_model') {
    await deps.queue.setModel(action.job, action.target, {
      by,
      mayChangeAccount,
    });
  }
};

/** Record the answer and any local state change in the approval transaction.
 * @param {ApprovalsDeps} deps - Store and clock
 * @param {Approval} approval - Decision
 * @param {{option:string,note?:string}|null} answer - Human selection or expiry default
 * @param {{by:string,via:string,mayChangeAccount?:boolean,principal?:string,personId?:string,tokenId?:string,ownLanding?:boolean,reviewSeriesId?:string|null}} actor - Decider and source of the answer
 */
export const applyChoice = async (deps, approval, answer, actor) => {
  const {
    by,
    via,
    ownLanding,
    reviewSeriesId,
    mayChangeAccount = false,
  } = actor;
  const detail = decisionDetail(approval);
  const action = detail.options.find(
    option => option.label === answer?.option
  )?.action;
  if (via !== 'expiry') {
    await verifyWorkflow(deps, approval, action, actor.principal ?? '');
    await enact(deps, approval, action, {
      by,
      reviewSeriesId,
      mayChangeAccount,
    });
  }
  await deps.store.run('UPDATE approvals SET detail = ? WHERE id = ?', [
    toJson({
      ...detail,
      choice: answer?.option,
      note: answer?.note,
      // An older Vespiary records this choice without a passkey.
      ...(action?.type === 'add_checks' && { confirmed: true }),
    }),
    approval.id,
  ]);
  await record(deps, {
    actor: by,
    actorPersonId: actor.personId,
    tokenId: actor.tokenId,
    via,
    action: 'decision.answer',
    target: approval.ref,
    data: {
      option: answer?.option,
      note: answer?.note,
      action,
      workRef: detail.work_ref,
      ...(ownLanding && action?.type === 'land' && { selfApproved: true }),
    },
  });
};
