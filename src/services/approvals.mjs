import { can, projectResource } from '#access/index.mjs';
import { actorName } from '#core/actors.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { toJson } from '#store/columns.mjs';

import { create } from './approval-create.mjs';
import { checkSelfDecision, isForOwners } from './approval-decision.mjs';
import { expireRow, expireDue, waitFor } from './approval-expiry.mjs';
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
import { personPrincipal, record } from './audit.mjs';
import { APPROVAL_POLL_MS, MCP_CONFIRM_KIND } from './constants.mjs';
import { createDecision } from './decision-create.mjs';
import { isDecision, mayChoose } from './decision-input.mjs';
import { applyChoice, choiceOf } from './decision-result.mjs';
import { decisionAnswers, recordDecisionWake } from './decision-wake.mjs';
import {
  decisionDetail,
  reviewAllowance,
  staleDecisions,
} from './decisions.mjs';
import { assertLandDecision } from './land-decision.mjs';
import { settleRequest } from './request-thread.mjs';
import {
  pendingReview,
  probeBranches,
  reviewOffer,
} from './review/owner-choices.mjs';
import { assertOwnerChoice, needsBranchProbe } from './review/owner.mjs';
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

/** @param {Approval} approval - Stored request
 * @param {ApprovalDecision} decision - Authenticated answer
 * @param {boolean|undefined} ownerPasskeyVerified - Verified review acceptance
 * @returns {Approval['detail']} Details to save with the decision */
const recordedDetail = (approval, decision, ownerPasskeyVerified) =>
  approval.kind === 'approval'
    ? {
        ...approval.detail,
        choice: decision.approve
          ? (decision.reviewChoice ?? 'another')
          : 'cancel',
        ownerPasskeyVerified,
      }
    : approval.detail;

/**
 * Records a decision on a pending approval, inside the caller's transaction.
 *
 * @param {ApprovalsDeps} deps - The store, transactor and clock
 * @param {Approval} approval - The pending approval
 * @param {ApprovalDecision} decision - The decision
 * @param {{reviewSeriesId:string|null,ownerPasskeyVerified?:true}} evidence - Bound review series and verified owner passkey
 * @returns {Promise<void>}
 */
const recordDecision = async (
  deps,
  approval,
  decision,
  { reviewSeriesId, ownerPasskeyVerified }
) => {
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
      personPrincipal(decision.principal),
      clock.now(),
      toJson(recordedDetail(approval, decision, ownerPasskeyVerified)),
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
 * Refuses a decider whose projects leave this approval out (an approval tied
 * to no job needs every project).
 *
 * @param {ServiceDeps} deps - The store
 * @param {Approval} approval - The approval
 * @param {ApprovalDecision} decision - Who decides, with roles and
 * permissions
 * @returns {Promise<void>}
 */
const assertMayDecide = async (deps, approval, decision) => {
  assertLandDecision(approval, decision);
  if (isDecision(approval) && !mayChoose(decision)) {
    throw forbidden('Only owners and admins can answer decisions');
  }
  if (isForOwners(approval) && !can(decision, 'instance.owner')) {
    throw forbidden('Only owners can decide this approval');
  }
  const project = await projectOf(deps, approval);

  if (!can(decision, 'job.approve', projectResource(project))) {
    throw forbidden(
      `${actorName(decision.by)} may not decide approvals ${project ? `for ${project.name}` : 'outside their projects'}`
    );
  }
};

/**
 * Approves or denies an approval. Only a pending, unexpired approval can be
 * decided, and only by someone allowed to approve for its project (owners,
 * approvers, or whoever their own permissions allow); one found expired is
 * marked so and refused.
 *
 * @param {ApprovalsDeps} deps - The approvals and queue dependencies
 * @param {string} ref - The ref (any case) or id
 * @param {ApprovalDecision} decision - The decision and who took it
 * @returns {Promise<Approval & { selfDecision: boolean }>} The decision and its audit flag
 */
const decide = async (deps, ref, decision) => {
  if (!can(decision, 'job.approve')) {
    throw forbidden('only owners and approvers can decide approvals');
  }

  /** @type {Awaited<ReturnType<typeof probeBranches>>|undefined} */
  let branches;
  if (needsBranchProbe(decision)) {
    const request = await get(deps, ref);
    await assertMayDecide(deps, request, decision);
    if (
      request.kind === 'approval' &&
      request.state === 'pending' &&
      request.expiresAt > deps.clock.now()
    ) {
      const current = await pendingReview(deps, request);
      branches = await probeBranches(current);
    }
  }

  const decided = await deps.tx.run(async () => {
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

    const selfDecision = checkSelfDecision(approval, row, decision);

    const ownerPasskeyVerified = await assertOwnerChoice(
      deps,
      approval,
      decision,
      branches
    );
    await recordDecision(deps, approval, decision, {
      reviewSeriesId: row.review_series_id,
      ownerPasskeyVerified,
    });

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
 * Closes a pending approval without choosing any answer, because it no longer
 * matters. It ends as cancelled, so whatever waits on it takes it as no.
 * Whoever may answer it may dismiss it. Its decision key stays taken, so what
 * filed it under that key finds this one again instead of asking anew.
 *
 * @param {ApprovalsDeps} deps - The store, transactor and clock
 * @param {string} idOrRef - The id or ref
 * @param {Omit<ApprovalDecision, 'approve'>} actor - Who dismisses it
 * @returns {Promise<Approval>} The dismissed approval
 */
const dismiss = async (deps, idOrRef, actor) => {
  const { store, tx, clock } = deps;
  if (!can(actor, 'job.approve')) {
    throw forbidden('only owners and approvers can dismiss approvals');
  }

  const dismissed = await tx.run(async () => {
    const row = await getRow(deps, idOrRef);
    const approval = toApproval(row);

    await assertMayDecide(deps, approval, { ...actor, approve: false });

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
        personPrincipal(actor.principal),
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
 * typeof list, pending: typeof pending, decide: typeof decide, approveSelected:
 * typeof approveSelected, listRules: typeof listRules, saveRule: typeof
 * saveRule, revokeRule: typeof revokeRule, cancel: typeof cancel, dismiss: typeof dismiss, expireDue:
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
      decide,
      approveSelected,
      listRules,
      saveRule,
      revokeRule,
      cancel,
      dismiss,
      expireDue,
      waitFor,
      addMessage,
      findByMessage,
      countPending,
      projectOf,
    }
  );
