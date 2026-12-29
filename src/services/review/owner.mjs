import { conflict } from '#core/errors.mjs';
import { queueAddress } from '#git/branches/work-target.mjs';
import { assertIdle, enrollmentOptions } from '#git/queue/edit-entry.mjs';
import { digest, policyFor as queuePolicy } from '#git/queue/policy.mjs';
import { landingHead, readLane } from '#git/queue/state.mjs';
import { sweepSites } from '#src/review/convergence.mjs';
import { fromJson } from '#store/columns.mjs';

import { record } from '../audit.mjs';
import { toJob } from '../job-model.mjs';
import { latestRound, requestEnrollment } from '../merge-policy.mjs';
import { assertReviewActive } from '../queue/review-stop.mjs';
import { lockJob } from '../queue/rows.mjs';
import { matchingRule } from '../standing-approvals.mjs';
import { workBases } from '../work-base.mjs';
import { canShipAfterTriage } from './convergence.mjs';
import {
  latestPinnedReview,
  queueFix,
  queueReview,
  queueTriage,
} from './dispatch.mjs';
import { fileRemaining } from './followup-filing.mjs';
import { policyFor } from './policy.mjs';
import { summary } from './prompts.mjs';
import { decisionDetails } from './rounds.mjs';
import { endedByOwner, resetFailures, save } from './state.mjs';
import { sha } from './verdict.mjs';

/** @import {Context,Series} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import {Approval,ApprovalDecision,ApprovalsDeps,Job,ServiceDeps} from '../types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

/**
 * Match owner actions to the evidence for the current work.
 * @param {Pick<Context,'work'|'data'|'policy'> & {deps:ServiceDeps}} ctx - Locked work
 * @returns {Promise<{ land?: Job, another?: 'review' | 'fix', sweep?: boolean
 * }>} The choices open to the owner
 */
async function available(ctx) {
  const { work, data, policy } = ctx;
  const head = work.metadata.commit;
  if (!policy.enabled || !sha.safeParse(head).success) {
    return {};
  }
  const previous = data.history.at(-1);
  const eligible =
    previous?.policy !== 'converge' || canShipAfterTriage(previous);
  let land;
  if (eligible) {
    land = await reviewForDecision(ctx, previous);
  }
  /** @type {'review'|'fix'|undefined} */
  let another = 'review';
  if (previous?.blockers.length) {
    another = policy.autoFix ? 'fix' : undefined;
  }
  return {
    land,
    another,
    sweep: another === 'fix' && Boolean(previous?.findings?.length),
  };
}

/**
 * Finds the review that may still approve the current commit.
 *
 * @param {{deps:ServiceDeps,work:Job,data:Series}} ctx - Current work
 * @param {Round|undefined} previous - Last review considered by the series
 * @returns {Promise<Job | undefined>} The review, or undefined
 */
export async function reviewForDecision(ctx, previous) {
  const { work, data } = ctx;
  const head = work.metadata.commit;
  if (previous?.workId !== work.id || previous.reviewedSha !== head) {
    return;
  }
  const latest = await latestPinnedReview(ctx.deps, work);
  if (
    latest?.state === 'succeeded' &&
    latest.id === data.reviewId &&
    latest.id === previous.reviewId &&
    (previous.findings || latest.metadata.reviewedSha === head) &&
    latest.metadata.baseCommit === head &&
    (!work.metadata.mergeSource ||
      work.metadata.mergeSource === latest.metadata.mergeSource)
  ) {
    return latest;
  }
}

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

/** Recheck the live series before storing a positive owner decision.
 * @param {ApprovalsDeps} deps - Approval services
 * @param {Approval} approval - Pending request
 * @param {ApprovalDecision} decision - Authenticated choice */
export async function assertOwnerChoice(deps, approval, decision) {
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
    await landingHead(project, work, latestRound.bind(null, deps));
    const bases = await workBases(deps, project, [work.id]);
    const base = bases.get(work.id);
    if (!base) {
      throw conflict('Cannot determine the branch this work was built for');
    }
    const queue = await queuePolicy({ services: deps }, project);
    const address = queueAddress(queue.bases, base);
    if (!address) {
      throw conflict('Choose a configured base to enroll this work');
    }
    const lane = await readLane({ services: deps }, project, address, {
      autopilot: true,
    });
    assertIdle(lane.entries);
    enrollmentOptions(lane.entries, work.id, actions.land.id);
  }
}

/** @param {Context} ctx - Locked work
 * @param {string} reason - Escalation trigger
 * @returns {Promise<void>} */
export async function escalate(ctx, reason) {
  const { deps, data, work, root } = ctx;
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

/**
 * Creates the approval that asks the owner what the loop does next.
 *
 * @param {Context} ctx - Locked work
 * @param {string} reason - Escalation trigger
 * @param {Awaited<ReturnType<typeof available>>} actions - Eligible choices
 * @param {string} [ruleId] - Matching authorization
 * @returns {Promise<Approval>} The pending approval
 */
function ownerRequest({ deps, data, work, root }, reason, actions, ruleId) {
  const history = summary(data.history);
  const head = work.metadata.commit;
  const choices = [
    ...(actions.land ? ['land'] : []),
    ...(actions.another ? ['another', 'three'] : []),
    ...(actions.sweep ? ['sweep'] : []),
    'cancel',
  ];
  const options = choices.map(
    choice =>
      ({
        land: 'accept findings and file follow-ups (recommended)',
        sweep: 'class sweep',
        another: 'one more round',
        three: 'three more rounds',
        cancel: 'cancel',
      })[choice]
  );
  const details = decisionDetails(data, Boolean(actions.another));
  return deps.approvals.create(
    {
      kind: 'approval',
      requestedBy: 'review-autopilot',
      jobId: root.id,
      timeoutSec: 86400,
      summary: `${reason} Blockers: ${details.trend.slice(-20).join(' → ') || 'unknown'}. ${details.recommendation} Review ${work.branch} at ${head}. Choices: ${options.join(', ')}.`,
      detail: {
        ...details,
        ...(ruleId && { standingRuleId: ruleId }),
        history,
        workId: work.id,
        head,
        reviewId: data.reviewId,
        options,
        choices,
        minors: data.history.flatMap(r => r.minors),
        report: data.history.at(-1)?.report,
        triage: data.history.at(-1)?.triage,
      },
    },
    { system: true, silent: Boolean(ruleId) }
  );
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
 * @param {string} [owner] - Explicit SHA-bound owner decision */
export async function approve(ctx, job, owner) {
  const { data, work } = ctx;
  const head = work.metadata.commit;
  await fileRemaining(ctx);
  data.approvedSha = head;
  if (owner) {
    data.ownerDecision = owner;
    data.followUps = [...new Set(data.history.flatMap(round => round.minors))];
  }
  const outside = await requestEnrollment(ctx, job, owner);
  if (outside) {
    data.reason = outside;
    await save(ctx, 'approved');
    return;
  }
  const reason = data.triagedBy
    ? 'Automatically approved after independent release triage. '
    : '';
  const status =
    data.history.at(-1)?.verdict === 'APPROVED'
      ? 'Ready to land'
      : 'Merge queue requires a fresh approved review';
  await save(ctx, 'approved', `${reason}${status}`);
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
    if (!actions.land || actions.land.id !== approval.detail.reviewId) {
      return save(ctx, 'stopped', 'Owner decision superseded.');
    }
    return approve(ctx, actions.land, approval.id);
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

/** @param {Context} ctx - Locked work awaiting independent evidence */
export async function requestTriage(ctx) {
  const handled = await queueTriage(ctx);
  if (!handled) {
    delete ctx.data.triageId;
    delete ctx.data.triageFailures;
    await escalate(
      ctx,
      'No independent reviewer is available for release triage.'
    );
  }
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
      'No independent reviewer is available to rule on the disputes.'
    );
  }
}
