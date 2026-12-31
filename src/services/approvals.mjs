import { can } from '#access/index.mjs';
import { conflict, forbidden, hasErrorCode } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { toJson } from '#store/columns.mjs';

import { probeReviewed } from './approval-acceptance.mjs';
import { create } from './approval-create.mjs';
import {
  assertAnswersSome,
  assertNotOwnProgram,
  checkSelfDecision,
  scopeOf,
} from './approval-decision.mjs';
import { expireRow, expireDue, waitFor } from './approval-expiry.mjs';
import { LACKS_CHANGE, lacksChange } from './approval-input.mjs';
import { projectOf } from './approval-query.mjs';
import {
  toApproval,
  getRow,
  get,
  list,
  pending,
  addMessage,
  findByMessage,
  countPending,
  askedBy,
} from './approval-read.mjs';
import { assertMayDecide, withCurrentRights } from './approval-rights.mjs';
import { personPrincipal, record } from './audit.mjs';
import { APPROVAL_POLL_MS, MCP_CONFIRM_KIND } from './constants.mjs';
import { createDecision } from './decision-create.mjs';
import { isDecision } from './decision-input.mjs';
import { applyChoice, choiceOf } from './decision-result.mjs';
import { decisionAnswers, recordDecisionWake } from './decision-wake.mjs';
import {
  decisionDetail,
  reviewAllowance,
  staleDecisions,
} from './decisions.mjs';
import { settleRequest } from './request-thread.mjs';
import { reviewOffer } from './review/owner-choices.mjs';
import { assertOwnerChoice } from './review/owner.mjs';
import { listRules, revokeRule, saveRule } from './standing-approvals.mjs';

/**
 * @import {
 *   Actor,
 *   Approval,
 *   ApprovalDecision,
 *   ApprovalsDeps,
 *   ApprovalsService,
 *   ServiceDeps,
 *   QueueService,
 *   SettingsService,
 * } from './types.d.ts'
 */
/** @import {TargetDeps} from '#git/review-target.mjs' */
/** @import { BoundOperations } from './types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

/**
 * @param {Approval} approval - Stored request
 * @param {ApprovalDecision} decision - Authenticated answer
 * @returns {boolean} Whether approval also removes an entry */
const isRemoval = (approval, decision) =>
  Boolean(
    decision.approve &&
    approval.kind === MCP_CONFIRM_KIND &&
    approval.detail.tool === 'merge_queue_add' &&
    approval.detail.removal
  );

/**
 * @param {Approval} approval - The pending approval
 * @param {ApprovalDecision} decision - The decision
 * @returns {Approval['detail']} What the decided approval keeps
 */
const decidedDetail = ({ kind, detail }, decision) =>
  kind === 'approval'
    ? {
        ...detail,
        choice: decision.approve
          ? (decision.reviewChoice ?? 'another')
          : 'cancel',
        ...(decision.via === 'web' &&
          decision.passkeyConfirmed && { passkeyConfirmed: true }),
      }
    : detail;

/**
 * Records a decision on a pending approval, inside the caller's transaction.
 *
 * @param {ApprovalsDeps} deps - The store, transactor and clock
 * @param {Approval} approval - The pending approval
 * @param {ApprovalDecision} decision - The decision
 * @param {string|null} reviewSeriesId - Bound review series
 * @returns {Promise<void>}
 */
const recordDecision = async (deps, approval, decision, reviewSeriesId) => {
  const { store, tx, clock } = deps;
  const state = decision.approve ? 'approved' : 'denied';
  const removal = isRemoval(approval, decision);
  if (removal) {
    approval.detail.removalApplied = true;
  }
  const result = await store.run(
    `UPDATE approvals SET state = ?, decided_by = ?, decided_via = ?, decider_person_id = ?, decided_at = ?, detail = ?, decision_key = NULL
     WHERE id = ? AND state = 'pending'`,
    [
      state,
      decision.by,
      decision.via,
      decision.personId ?? null,
      clock.now(),
      toJson(decidedDetail(approval, decision)),
      approval.id,
    ]
  );

  if (result.changes === 0) {
    throw conflict(`approval ${approval.ref} was decided concurrently`);
  }

  if (removal) {
    await deps.removeEntry(approval);
  }
  const choice = choiceOf(approval, decision);
  await settleRequest(deps, approval.ref, state, { by: decision.by, choice });
  if (isDecision(approval)) {
    await applyChoice(deps, approval, choice, {
      ...decision,
      reviewSeriesId,
      mayChangeAccount: can(decision, 'instance.owner'),
    });
  }
  await tx.append(
    'approval.decided',
    { kind: 'approval', id: approval.id },
    {
      approvalId: approval.id,
      ref: approval.ref,
      kind: approval.kind,
      approved: decision.approve,
      state,
      by: decision.by,
      via: decision.via,
      ...(choice && { option: choice.option }),
      jobId: approval.jobId,
    }
  );
};

/**
 * Approves or denies an approval. Only a pending, unexpired approval can be
 * decided, and only by someone its kind and project allow (`mayDecide`); one
 * found expired is marked so and refused. An edit whose change nobody was shown
 * can only be denied, wherever the answer comes from.
 *
 * @param {ApprovalsDeps} deps - The approvals and queue dependencies
 * @param {string} ref - The ref (any case) or id
 * @param {ApprovalDecision} given - The decision and who took it
 * @returns {Promise<Approval & { selfDecision: boolean }>} The decision and its audit flag
 */
const decide = async (deps, ref, given) => {
  const source = await probeReviewed(deps, ref, given);

  const decided = await deps.tx.run(async () => {
    const decision = await withCurrentRights(deps, given);

    assertAnswersSome(decision, 'decide');

    const row = await getRow(deps, ref);
    const approval = toApproval(row);

    await assertMayDecide(deps, approval, decision);

    if (approval.state !== 'pending') {
      throw conflict(`approval ${approval.ref} is already ${approval.state}`);
    }

    if (approval.expiresAt <= deps.clock.now()) {
      await expireRow(deps, approval);

      return { expired: approval.ref };
    }

    if (decision.approve && lacksChange(approval)) {
      throw forbidden(`${approval.ref}: ${LACKS_CHANGE}`);
    }

    const selfDecision = checkSelfDecision(approval, row, decision);
    await assertNotOwnProgram(deps, row, decision);

    await assertOwnerChoice(deps, approval, decision, source);
    await recordDecision(deps, approval, decision, row.review_series_id);

    return { id: approval.id, selfDecision };
  });

  if ('expired' in decided) {
    throw conflict(`approval ${decided.expired} has expired`);
  }

  const approval = await get(deps, decided.id);
  return { ...approval, selfDecision: decided.selfDecision };
};

/** Decide one selected default and attach its audit entry atomically.
 * @param {ApprovalsDeps} deps - Approval transaction
 * @param {string} id - Selected approval id
 * @param {string} batch - Batch identifier
 * @param {Omit<ApprovalDecision, 'approve' | 'passkeyConfirmed'>} actor - Batch owner
 * @returns {Promise<string>} Reference of the approved request. */
const approveSelected = (deps, id, batch, actor) =>
  deps.tx.run(async () => {
    if (!can(actor, 'instance.owner')) {
      throw forbidden('Only owners can approve a batch');
    }
    const approval = await get(deps, id);
    let option;
    if (isDecision(approval)) {
      const detail = decisionDetail(approval);
      if (detail.landing) {
        // Its default only closes the request and lands nothing.
        throw conflict('Choose Land tested commit for this request instead');
      }
      const selected = detail.options.find(
        item => item.label === detail.default
      );
      if (!selected || selected.action) {
        throw conflict('This decision requires an explicit option');
      }
      option = selected.label;
    }
    const result = await decide(deps, approval.id, {
      ...actor,
      approve: true,
      // A batch sign-in never confirms an individual upgrade reference.
      passkeyConfirmed: false,
      option,
    });
    await record(deps, {
      actor: actor.by,
      actorPersonId: personPrincipal(actor.principal),
      via: actor.via,
      action: 'approval.approve',
      target: result.ref,
      data: {
        kind: result.kind,
        batch,
        option,
        ...(result.selfDecision && { selfApproved: true }),
      },
    });
    return result.ref;
  });

/**
 * Refuses whoever may not close this approval unanswered: whoever may not
 * answer it, and a program of whoever asked.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Row} row - The approval, with who asked
 * @param {ApprovalDecision} actor - Who dismisses it, with the rights of now
 * @returns {Promise<void>}
 */
const assertMayDismiss = async (deps, row, actor) => {
  await assertMayDecide(deps, toApproval(row), actor);
  await assertNotOwnProgram(deps, row, actor);
};

/**
 * Whether `dismiss` would let them, so that only they are offered it.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} idOrRef - The id or ref
 * @param {Omit<ApprovalDecision, 'approve'>} given - Who would dismiss it
 * @returns {Promise<boolean>} Whether they may
 */
const mayDismiss = async (deps, idOrRef, given) => {
  try {
    const actor = await withCurrentRights(deps, { ...given, approve: false });
    assertAnswersSome(actor, 'dismiss');
    const row = await getRow(deps, idOrRef);
    await assertMayDismiss(deps, row, actor);
  } catch (error) {
    if (!hasErrorCode(error, 'E_FORBIDDEN')) {
      throw error;
    }

    return false;
  }

  return true;
};

/**
 * Closes a pending approval without choosing any answer, because it no longer
 * matters. It ends as cancelled, so whatever waits on it takes it as no.
 * Whoever may answer it may dismiss it, and nobody else: one's own program may
 * not either. Its decision key stays taken, so what filed it under that key
 * finds this one again instead of asking anew.
 *
 * @param {ApprovalsDeps} deps - The store, transactor and clock
 * @param {string} idOrRef - The id or ref
 * @param {Omit<ApprovalDecision, 'approve'>} given - Who dismisses it
 * @returns {Promise<Approval>} The dismissed approval
 */
const dismiss = async (deps, idOrRef, given) => {
  const { store, tx, clock } = deps;

  const dismissed = await tx.run(async () => {
    const actor = await withCurrentRights(deps, { ...given, approve: false });
    assertAnswersSome(actor, 'dismiss');

    const row = await getRow(deps, idOrRef);
    const approval = toApproval(row);

    await assertMayDismiss(deps, row, actor);

    if (approval.state !== 'pending') {
      throw conflict(`approval ${approval.ref} is already ${approval.state}`);
    }
    if (approval.expiresAt <= clock.now()) {
      await expireRow(deps, approval);

      return { expired: approval.ref };
    }

    const result = await store.run(
      "UPDATE approvals SET state = 'cancelled', decided_by = ?, decided_via = ?, decider_person_id = ?, decided_at = ?, detail = ? WHERE id = ? AND state = 'pending'",
      [
        actor.by,
        actor.via,
        actor.personId ?? null,
        clock.now(),
        toJson({ ...approval.detail, dismissed: true }),
        approval.id,
      ]
    );
    if (result.changes === 0) {
      throw conflict(`approval ${approval.ref} was decided concurrently`);
    }

    await settleRequest(deps, approval.ref, 'cancelled', actor);
    await tx.append(
      'approval.decided',
      { kind: 'approval', id: approval.id },
      {
        approvalId: approval.id,
        ref: approval.ref,
        kind: approval.kind,
        approved: false,
        state: 'cancelled',
        dismissed: true,
        by: actor.by,
        via: actor.via,
        jobId: approval.jobId,
      }
    );

    return { id: approval.id };
  });

  if ('expired' in dismissed) {
    throw conflict(`approval ${dismissed.expired} has expired`);
  }

  return get(deps, dismissed.id);
};

/**
 * Withdraws a pending approval.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} idOrRef - The id or ref
 * @param {Actor} actor - Who withdrew it
 * @returns {Promise<Approval>} The cancelled approval
 */
export const cancel = async (deps, idOrRef, actor) => {
  const { store, tx, clock } = deps;
  const approval = await get(deps, idOrRef);

  await tx.run(async () => {
    const result = await store.run(
      "UPDATE approvals SET state = 'cancelled', decided_by = ?, decider_person_id = ?, decided_at = ?, decision_key = NULL WHERE id = ? AND state = 'pending'",
      [
        actor.by,
        actor.personId ?? personPrincipal(actor.principal),
        clock.now(),
        approval.id,
      ]
    );

    if (result.changes === 0) {
      throw conflict(`approval ${approval.ref} is not pending`);
    }

    await settleRequest(deps, approval.ref, 'cancelled', actor);
    await tx.append(
      'approval.decided',
      { kind: 'approval', id: approval.id },
      {
        approvalId: approval.id,
        ref: approval.ref,
        kind: approval.kind,
        approved: false,
        state: 'cancelled',
        by: actor.by,
      }
    );
  });

  return get(deps, approval.id);
};

/**
 * Approvals: actions an agent or Vespiary may only take once a trusted human
 * agrees, over chat or the dashboard.
 *
 * @param {ServiceDeps & TargetDeps} deps - The store and review transport
 * @param {{ settings: SettingsService, projects: ApprovalsDeps['projects'], kv: ApprovalsDeps['kv'], queue: ApprovalsDeps['queue'], verifyTerms: ApprovalsDeps['verifyTerms'], removeEntry: ApprovalsDeps['removeEntry'] }} services - Settings and queue
 * @param {{ pollMs?: number }} [options] - How often `waitFor` re-reads the
 * row
 * @returns {BoundOperations<{ get: typeof get, reviewOffer: typeof reviewOffer, askedBy: typeof askedBy, create:
 * typeof create, createDecision: typeof createDecision, reviewAllowance: typeof
 * reviewAllowance, staleDecisions: typeof staleDecisions, decisionAnswers:
 * typeof decisionAnswers, recordDecisionWake: typeof recordDecisionWake, list:
 * typeof list, pending: typeof pending, scopeOf: typeof scopeOf, decide: typeof decide, approveSelected:
 * typeof approveSelected, listRules: typeof listRules, saveRule: typeof
 * saveRule, revokeRule: typeof revokeRule, cancel: typeof cancel, dismiss: typeof dismiss, mayDismiss: typeof mayDismiss, expireDue:
 * typeof expireDue, waitFor: typeof waitFor, addMessage: typeof addMessage,
 * findByMessage: typeof findByMessage, countPending: typeof countPending,
 * projectOf: typeof projectOf }>} The approval operations with their services
 * bound.
 */
export const createApprovalsService = (
  deps,
  { settings, projects, kv, queue, verifyTerms, removeEntry },
  options = {}
) =>
  bindOperations(
    {
      ...deps,
      settings,
      projects,
      kv,
      queue,
      verifyTerms,
      removeEntry,
      pollMs: options.pollMs ?? APPROVAL_POLL_MS,
    },
    {
      get,
      reviewOffer,
      askedBy,
      create,
      createDecision,
      reviewAllowance,
      staleDecisions,
      decisionAnswers,
      recordDecisionWake,
      list,
      pending,
      scopeOf,
      decide,
      approveSelected,
      listRules,
      saveRule,
      revokeRule,
      cancel,
      dismiss,
      mayDismiss,
      expireDue,
      waitFor,
      addMessage,
      findByMessage,
      countPending,
      projectOf,
    }
  );
