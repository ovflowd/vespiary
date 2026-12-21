import { conflict } from '#core/errors.mjs';
import { assertIdle, enrollmentOptions } from '#git/edit-entry.mjs';
import { digest } from '#git/queue-policy.mjs';
import { landingHead, readLane } from '#git/queue-state.mjs';
import { sweepSites } from '#src/review/convergence.mjs';

import { toJob } from '../job-model.mjs';
import { setValue } from '../kv.mjs';
import { latestRound } from '../merge-policy.mjs';
import { assertReviewActive } from '../queue/review-stop.mjs';
import { lockJob } from '../queue/rows.mjs';
import { fromJson } from '../utils.mjs';
import { canShipAfterTriage } from './convergence.mjs';
import {
  latestPinnedReview,
  queueFix,
  queueReview,
  queueTriage,
} from './dispatch.mjs';
import { fileFollowups } from './followups.mjs';
import { enrollOnApproval, policyFor } from './policy.mjs';
import { summary } from './prompts.mjs';
import { decisionDetails } from './rounds.mjs';
import { save } from './state.mjs';
import { sha } from './verdict.mjs';

/** @import {Context,Series} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import {Approval,ApprovalDecision,ApprovalsDeps,Job,ServiceDeps} from '../types.d.ts' */

/** Match owner actions to the evidence for the current work.
 * @param {Pick<Context,'work'|'data'|'policy'> & {deps:ServiceDeps}} ctx - Locked work */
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

/** @param {{deps:ServiceDeps,work:Job,data:Series}} ctx - Current work
 * @param {Round|undefined} previous - Last review considered by the series */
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

/** Lock the series and verify that this is still its pending request.
 * @param {ApprovalsDeps} deps - Approval services
 * @param {Approval} approval - Owner request */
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
    const lane = await readLane({ services: deps }, project, undefined, {
      autopilot: true,
    });
    assertIdle(lane.entries);
    enrollmentOptions(lane.entries, work.id, actions.land.id);
  }
}

/** @param {Context} ctx - Locked work
 * @param {string} reason - Escalation trigger */
export async function escalate(ctx, reason) {
  const { deps, data, work, root } = ctx;
  const history = summary(data.history);
  const head = work.metadata.commit;
  const actions = await available(ctx);
  const choices = [
    ...(actions.land ? ['land'] : []),
    ...(actions.another ? ['another', 'three'] : []),
    ...(actions.sweep ? ['sweep'] : []),
    'cancel',
  ];
  const options = choices.map(
    choice =>
      ({
        land: 'land with follow-ups filed (recommended)',
        sweep: 'class sweep',
        another: 'one more round',
        three: 'three more rounds',
        cancel: 'cancel',
      })[choice]
  );
  const details = decisionDetails(data, Boolean(actions.another));
  const approval = await deps.approvals.create(
    {
      kind: 'approval',
      requestedBy: 'review-autopilot',
      jobId: root.id,
      timeoutSec: 86400,
      summary: `${reason} Blockers: ${details.trend.slice(-20).join(' → ') || 'unknown'}. ${details.recommendation} Review ${work.branch} at ${head}. Choices: ${options.join(', ')}.`,
      detail: {
        ...details,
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
    { system: true }
  );
  data.approvalId = approval.id;
  data.reason = reason;
  await save(ctx, 'needs owner', 'Review stuck: owner decision required');
}

/** @param {Context} ctx - Locked work
 * @param {Job} job - Latest reviewer
 * @param {string} [owner] - Explicit SHA-bound owner decision */
export async function approve(ctx, job, owner) {
  const { data, work, policy, deps } = ctx;
  const head = work.metadata.commit;
  data.approvedSha = head;
  if (owner) {
    data.ownerDecision = owner;
    data.followUps = [...new Set(data.history.flatMap(round => round.minors))];
  }
  if (enrollOnApproval(policy, owner)) {
    await setValue(deps, {
      namespace: 'merge.reviews',
      key: `${job.finishedAt}-${job.id}`,
      value: {
        project: work.projectId,
        id: work.id,
        head,
        review: job.id,
        autopilot: true,
      },
    });
  }
  const reason = data.triagedBy
    ? 'Automatically approved after independent release triage. '
    : '';
  await save(ctx, 'approved', `${reason}Ready to land`);
}

/** Consume an owner decision once, under the same lock as its next action.
 * @param {Context} ctx - Locked work */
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
  if (
    approval.state !== 'approved' ||
    approval.detail.head !== work.metadata.commit ||
    approval.detail.workId !== work.id
  ) {
    return save(ctx, 'stopped', 'Owner decision cancelled, expired or stale.');
  }
  const actions = await available(ctx);
  if (approval.detail.choice === 'land') {
    if (!actions.land || actions.land.id !== approval.detail.reviewId) {
      return save(ctx, 'stopped', 'Owner decision superseded.');
    }
    const last = data.history.at(-1);
    if (last?.triage?.answers) {
      await fileFollowups(ctx, last, true);
    }
    return approve(ctx, actions.land, approval.id);
  }
  return continueAfterDecision(ctx, actions, approval);
}

/** @param {Context} ctx - Locked work
 * @param {Awaited<ReturnType<typeof available>>} actions - Eligible next actions
 * @param {Approval} approval - Owner's choice */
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
  data.failures = 0;
  delete data.contractFailures;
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
 * @param {boolean} [retry] - Request a fresh review */
export async function requestReview(ctx, retry = false) {
  const handled = await queueReview(ctx, retry);
  if (!handled) {
    await escalate(
      ctx,
      'No independent reviewer is available to rule on the disputes.'
    );
  }
}
