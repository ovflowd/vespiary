import { conflict, forbidden } from '#core/errors.mjs';
import { withoutMarks } from '#core/text.mjs';
import { digest } from '#git/queue/policy.mjs';
import { acceptanceRecorded } from '#git/queue/review-approval.mjs';
import { sweepSites } from '#src/review/convergence.mjs';
import { fromJson } from '#store/columns.mjs';

import { personId } from '../approval-query.mjs';
import { record } from '../audit.mjs';
import { otherReleaseNode } from '../ci-repair-limits.mjs';
import { toJob } from '../job-model.mjs';
import { requestEnrollment } from '../merge-policy.mjs';
import { assertReviewActive } from '../queue/review-stop.mjs';
import { lockJob } from '../queue/rows.mjs';
import { matchingRule } from '../standing-approvals.mjs';
import { missingFixBase, partialFixReview } from './children.mjs';
import { queueFix, queueReview, queueTriage } from './dispatch.mjs';
import { fileMinors, fileRemaining } from './followup-filing.mjs';
import {
  available,
  ownerRequest,
  checkQueue,
  assertSource,
} from './owner-choices.mjs';
import { policyFor } from './policy.mjs';
import { roundDecision, selfExtends } from './rounds.mjs';
import { endedByOwner, resetFailures, save } from './state.mjs';

/** @import {SourceObservation} from './owner-choices.mjs' */
/** @import {Context,Series} from './autopilot.mjs' */
/** @import {Approval,ApprovalDecision,ApprovalsDeps,Job} from '../types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

const REMEDY =
  "no node with job slots can run another provider or model. Sign one in to another provider, or add a second preferred model to the reviewer's provider.";

/**
 * Lock the series and verify that this is still its pending request.
 * @param {ApprovalsDeps} deps - Approval services
 * @param {Approval} approval - Owner request
 * @returns {Promise<{ root: Row, data: Series }>} The locked root and its
 * series
 */
async function lockOwnerRound(deps, approval) {
  if (!approval.jobId) {
    throw conflict('Review decision has no work item');
  }
  const root = await lockJob(deps, approval.jobId);
  await assertReviewActive(deps, 'review', root.id);
  /** @type {Series} */
  const data = fromJson(root.review_data, {});
  const status =
    root.review_status === 'paused' ? data.pausedFrom : root.review_status;
  if (
    !['needs owner', 'needs owner decision'].includes(status) ||
    !data.history ||
    data.approvalId !== approval.id ||
    data.workId !== approval.detail.workId
  ) {
    throw conflict('Review decision is unavailable');
  }
  return { root, data };
}

/** @param {ApprovalDecision} decision - Authenticated response
 * @returns {boolean} Whether a person confirmed with a passkey */
const withPasskey = decision =>
  decision.via === 'web' &&
  decision.passkeyConfirmed === true &&
  Boolean(personId(decision.principal));

/** @param {ApprovalDecision} decision - Authenticated response
 * @returns {boolean} Whether a token named the request */
const byToken = decision => decision.via === 'token' && decision.named === true;

/** @param {ApprovalDecision} decision - Authenticated response
 * @returns {boolean} Whether this decision requires a remote observation. A
 * token's person is not read yet here; the read checks the rights itself. */
export const needsSourceProbe = decision =>
  decision.approve &&
  decision.reviewChoice === 'land' &&
  (withPasskey(decision) || byToken(decision));

/** @param {ApprovalDecision} decision - Authenticated response
 * @returns {boolean} Whether it may accept the findings of a review */
const confirmed = decision =>
  withPasskey(decision) || (byToken(decision) && Boolean(decision.personId));

/** An older member stops the loop over a token's yes.
 * @param {ApprovalsDeps} deps - Nodes
 * @param {ApprovalDecision} decision - Authenticated response */
async function assertMembersRead(deps, decision) {
  if (decision.via !== 'token') {
    return;
  }
  const node = await otherReleaseNode(deps);
  if (node) {
    throw conflict(
      `${withoutMarks(node.name)} runs Vespiary ${node.version}, which cannot read what a token accepted. Update or remove it, or confirm with a passkey.`
    );
  }
}

/** Recheck the live series before storing a positive owner decision.
 * @param {ApprovalsDeps} deps - Approval services
 * @param {Approval} approval - Pending request
 * @param {ApprovalDecision} decision - Authenticated choice
 * @param {SourceObservation} [source] - Remote observation */
export async function assertOwnerChoice(deps, approval, decision, source) {
  if (approval.kind !== 'approval') {
    return;
  }
  const choice = decision.reviewChoice ?? 'another';
  const { root, data } = await lockOwnerRound(deps, approval);
  if (!decision.approve) {
    return;
  }
  let row = root;
  if (data.workId !== root.id) {
    row = await lockJob(deps, data.workId);
  }
  const work = toJob(row);
  const project = await deps.projects.get(work.projectId, { idOnly: true });
  const policy = await policyFor(deps.settings, project);
  policy.convergence = data.policy ?? policy.convergence;
  const actions = await available({ deps, work, data, policy });
  const origin = fromJson(root.metadata, {}).mergeSource;
  const offered = {
    another: actions.another,
    three: actions.another,
    sweep: actions.sweep,
    land: actions.land && actions.land.id === approval.detail.reviewId,
  }[choice];
  if (
    work.state !== 'succeeded' ||
    work.metadata.commit !== approval.detail.head ||
    [work.metadata.mergeSource, origin].some(
      value => value && value !== digest(project.source)
    ) ||
    !offered
  ) {
    throw conflict('Review decision is unavailable for this head');
  }
  if (choice === 'land' && actions.land) {
    const ctx = { deps, root: toJob(root), project, work };
    await checkQueue(ctx, actions.land);
    if (!confirmed(decision)) {
      throw forbidden(
        "Confirm Accept findings in the dashboard with a passkey, or with an owner's token that names it."
      );
    }
    await assertMembersRead(deps, decision);
    assertSource(ctx, source);
  }
}

/** @param {Context} ctx - Locked work
 * @param {string} reason - Escalation trigger
 * @returns {Promise<void>} */
export async function escalate(ctx, reason) {
  const { deps, data, work, root } = ctx;
  // The notes show as follow-ups now, not only once somebody has answered.
  await fileMinors(ctx);
  const actions = await available(ctx);
  let rule;
  if (
    actions.another &&
    (!work.metadata.mergeSource ||
      work.metadata.mergeSource === digest(ctx.project.source)) &&
    work.projectId === root.projectId &&
    data.history.length <
      Math.min(data.standingLimit ?? Infinity, ctx.policy.maxTotalRounds)
  ) {
    rule = await matchingRule(
      deps,
      reason,
      work.projectId,
      data.history.length
    );
  }
  const approval = await ownerRequest(ctx, reason, actions, rule?.id);
  data.approvalId = approval.id;
  data.reason = reason;
  await save(
    ctx,
    'needs owner',
    rule ? undefined : 'Review stuck: owner decision required'
  );
  if (rule) {
    await applyStandingApproval(ctx, approval, rule, actions.another);
  }
}

/** Go on to the next fix, or ask a person once.
 * @param {Context} ctx - Locked work after a review with blockers
 * @returns {Promise<void>} */
export async function goOn(ctx) {
  const reason = await roundDecision(ctx);
  if (!reason) {
    return queueFix(ctx);
  }
  const { policy, data } = ctx;
  const round = data.history.at(-1);
  // Triaged first, the one question can also offer to accept the findings.
  if (
    selfExtends(policy) &&
    policy.convergence === 'converge' &&
    round?.findings &&
    !round.triage
  ) {
    data.askReason = reason;
    return requestTriage(ctx);
  }
  return escalate(ctx, reason);
}

/** @param {Context} ctx - Locked work
 * @param {Approval} approval - Original approval request
 * @param {NonNullable<Awaited<ReturnType<typeof matchingRule>>>} rule - Authorizing rule
 * @param {'fix'|'review'|undefined} action - Next work
 * @returns {Promise<void>} */
async function applyStandingApproval(ctx, approval, rule, action) {
  const { deps, data } = ctx;
  await deps.approvals.decide(approval.id, {
    approve: true,
    by: `person:${rule.ownerId}`,
    principal: rule.ownerId,
    roles: ['owner'],
    via: 'standing-rule',
    reviewChoice: 'another',
  });
  await record(deps, {
    actor: `person:${rule.ownerId}`,
    actorPersonId: rule.ownerId,
    via: 'daemon',
    action: 'approval.standing-rule',
    target: approval.ref,
    data: { rule, request: approval, rounds: data.history.length },
  });
  delete data.approvalId;
  delete data.reason;
  data.standingLimit = Math.min(
    data.standingLimit ?? Infinity,
    rule.maxRounds,
    ctx.policy.maxTotalRounds
  );
  if (rule.kind === 'round-limit') {
    return action === 'fix' ? queueFix(ctx) : requestReview(ctx, true);
  }
  resetFailures(data);
  return requestReview(ctx, true);
}

/** @param {Context} ctx - Locked work
 * @param {Job} job - Latest reviewer
 * @param {Approval} [owner] - Explicit SHA-bound owner decision
 * @returns {Promise<void>} */
export async function approve(ctx, job, owner) {
  const { data, work } = ctx;
  const head = work.metadata.commit;
  if (partialFixReview(ctx, job)) {
    return requestReview(ctx, true);
  }
  const missing = await missingFixBase(ctx);
  if (missing) {
    data.reason = missing;
    return save(ctx, 'blocked', missing);
  }
  await fileRemaining(ctx);
  data.approvedSha = head;
  delete data.pendingTargetReview;
  delete data.reason;
  const accepted = Boolean(owner && acceptanceRecorded(owner, ctx.root.id));
  if (owner) {
    data.ownerDecision = owner.id;
    data.ownerDecisionNeedsReview = !accepted;
    data.followUps = [...new Set(data.history.flatMap(round => round.minors))];
  }
  const approved = owner
    ? accepted
    : data.history.at(-1)?.verdict === 'APPROVED';
  if (approved) {
    const { reason, pending } = await requestEnrollment(ctx, job, owner?.id);
    if (reason) {
      data.reason = reason;
      if (pending) {
        data.pendingTargetReview = job.id;
      }
      await save(ctx, 'approved');
      return;
    }
  }
  const reason = data.triagedBy
    ? 'Automatically approved after independent release triage. '
    : '';
  const status = approved
    ? 'Ready to land'
    : `${owner ? 'Findings accepted.' : 'Automatic triage alone cannot queue this commit.'} Request a fresh review.`;
  await save(ctx, 'approved', `${reason}${status}`);
}

/**
 * @param {Context['deps']} deps - Approvals
 * @param {Approval} approval - A yes to landing with open findings
 * @returns {Promise<boolean>} Whether it still counts. Older socket and
 * dashboard answers, with no record, still file their follow-ups.
 */
async function countsToLand(deps, approval) {
  if (!approval.answered) {
    return ['socket', 'web'].includes(String(approval.decidedVia));
  }
  if (!deps.approvals.answerStands(approval).ok) {
    return false;
  }
  if (approval.answered.how !== 'token') {
    return true;
  }
  const revoked = await deps.approvals.tokenRevoked(approval);
  return !revoked;
}

/**
 * Consume an owner decision once, under the same lock as its next action.
 * @param {Context} ctx - Locked work
 * @returns {Promise<void>}
 */
export async function resolveOwner(ctx) {
  const { deps, data, work } = ctx;
  if (!data.approvalId) {
    return;
  }
  const approval = await deps.approvals.get(data.approvalId);
  if (approval.state === 'pending') {
    return;
  }
  delete data.approvalId;
  delete data.reason;
  if (approval.state !== 'approved') {
    const { reason, message } = endedByOwner(approval.state);
    data.reason = reason;
    return save(ctx, 'stopped', message);
  }
  if (
    approval.detail.head !== work.metadata.commit ||
    approval.detail.workId !== work.id
  ) {
    return save(ctx, 'stopped', 'Owner decision superseded.');
  }
  const actions = await available(ctx);
  if (approval.detail.choice === 'land') {
    const counts = await countsToLand(deps, approval);
    if (!counts) {
      return save(
        ctx,
        'stopped',
        'Owner evidence missing. Request a fresh review.'
      );
    }
    if (!actions.land || actions.land.id !== approval.detail.reviewId) {
      return save(ctx, 'stopped', 'Owner decision superseded.');
    }
    return approve(ctx, actions.land, approval);
  }
  return continueAfterDecision(ctx, actions, approval);
}

/**
 * Grants the chosen rounds and queues the next step.
 *
 * @param {Context} ctx - Locked work
 * @param {Awaited<ReturnType<typeof available>>} actions - Eligible next actions
 * @param {Approval} approval - Owner's choice
 * @returns {Promise<void>}
 */
function continueAfterDecision(ctx, actions, approval) {
  const { data } = ctx;
  const sweep = approval.detail.choice === 'sweep';
  if (!actions.another || (sweep && !actions.sweep)) {
    return escalate(
      ctx,
      'The requested round is unavailable under the current review policy.'
    );
  }
  const rounds = data.history.filter(item => item.reviewedSha);
  data.automatic = false;
  data.roundLimit =
    rounds.length + (approval.detail.choice === 'three' ? 3 : 1);
  delete data.standingLimit;
  resetFailures(data);
  const last = rounds.at(-1);
  if (sweep && last) {
    last.sweep = sweepSites(
      rounds.map(item => item.findings ?? []),
      true
    );
  }
  return actions.another === 'fix' ? queueFix(ctx) : requestReview(ctx, true);
}

/** @param {Context} ctx - Locked work awaiting independent evidence
 * @returns {Promise<void>} */
export async function requestTriage(ctx) {
  const handled = await queueTriage(ctx);
  if (handled) {
    return;
  }
  const { data, policy } = ctx;
  delete data.triageId;
  delete data.triageFailures;
  const reason = data.askReason;
  delete data.askReason;
  if (!reason && selfExtends(policy)) {
    return goOn(ctx);
  }
  return escalate(
    ctx,
    reason ??
      `No independent reviewer is available for release triage: ${REMEDY}`
  );
}

/** @param {Context} ctx - Locked work
 * @param {boolean} [retry] - Request a fresh review
 * @returns {Promise<void>} */
export async function requestReview(ctx, retry = false) {
  if (ctx.data.history.length >= (ctx.data.standingLimit ?? Infinity)) {
    return escalate(ctx, 'Standing approval round limit reached.');
  }
  const handled = await queueReview(ctx, retry);
  if (!handled) {
    await escalate(
      ctx,
      ctx.refused
        ? 'No independent model is available after the provider declined the review.'
        : `No independent reviewer is available to rule on the disputes: ${REMEDY}`
    );
  }
}
