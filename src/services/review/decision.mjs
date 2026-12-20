import { conflict } from '#core/errors.mjs';
import { assertIdle, enrollmentOptions } from '#git/edit-entry.mjs';
import { digest } from '#git/queue-policy.mjs';
import { landingHead, readLane } from '#git/queue-state.mjs';

import { toJob } from '../job-model.mjs';
import { setValue } from '../kv.mjs';
import { latestRound } from '../merge-policy.mjs';
import { inheritContext } from '../queue/continuation.mjs';
import { lockJob } from '../queue/rows.mjs';
import { fromJson } from '../utils.mjs';
import { recurring } from './consolidation.mjs';
import { latestPinnedReview, queueFix, review } from './dispatch.mjs';
import { policyFor } from './policy.mjs';
import { summary } from './prompts.mjs';
import { outcomes, structuredVerdict } from './reports.mjs';
import { decisionDetails, roundDecision } from './rounds.mjs';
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
  const land = await reviewForDecision(ctx, previous);
  /** @type {'review'|'fix'|undefined} */
  let another = 'review';
  if (previous?.blockers.length) {
    another = policy.autoFix ? 'fix' : undefined;
  }
  return { land, another };
}

/** @param {{deps:ServiceDeps,work:Job,data:Series}} ctx - Current work
 * @param {Round|undefined} previous - Last review considered by the series */
async function reviewForDecision(ctx, previous) {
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
    latest.metadata.reviewedSha === head &&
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
  const actions = await available({ deps, work, data, policy });
  const origin = fromJson(root.metadata, {}).mergeSource;
  const offered =
    choice === 'land'
      ? actions.land && actions.land.id === approval.detail.reviewId
      : actions.another;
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
async function escalate(ctx, reason) {
  const { deps, data, work, root } = ctx;
  const history = summary(data.history);
  const head = work.metadata.commit;
  const actions = await available(ctx);
  const choices = [
    ...(actions.land ? ['land'] : []),
    ...(actions.another ? ['another', 'three'] : []),
    'cancel',
  ];
  const options = choices.map(
    choice =>
      ({
        land: 'land as is with the listed minors filed as follow-ups',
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
async function approve(ctx, job, owner) {
  const { data, work, policy, deps } = ctx;
  const head = work.metadata.commit;
  data.approvedSha = head;
  if (owner) {
    data.ownerDecision = owner;
    data.followUps = [...new Set(data.history.flatMap(round => round.minors))];
  }
  if (policy.autoQueue || owner) {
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
  await save(ctx, 'approved', 'Ready to land');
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
    return approve(ctx, actions.land, approval.id);
  }
  if (!actions.another) {
    return escalate(
      ctx,
      'Another round is unavailable under the current review policy.'
    );
  }
  data.automatic = false;
  data.roundLimit =
    data.history.filter(r => r.reviewedSha).length +
    (approval.detail.choice === 'three' ? 3 : 1);
  data.failures = 0;
  if (actions.another === 'fix') {
    return queueFix(ctx);
  }
  return review(ctx, true);
}

/** @param {Context} ctx - Locked series
 * @param {Job} job - Finished attempt */
async function resultText({ deps }, job) {
  const row = await deps.store.get(
    'SELECT text FROM job_results WHERE job_id=?',
    [job.id]
  );
  return String(row?.text ?? job.resultSummary ?? '');
}

/** @param {Context} ctx - Locked series */
export async function verifyFix(ctx) {
  const { data, work } = ctx;
  const prior = data.history.findLast(r => r.reviewedSha);
  if (!prior) {
    return review(ctx);
  }
  await inheritContext(ctx.deps, ctx.root.id, new Set([work.id]));
  const text = await resultText(ctx, work);
  const responses = outcomes(
    text,
    prior.blockers.map((_, i) => `B${i + 1}`)
  );
  if (!responses) {
    return escalate(
      ctx,
      'Incomplete fix report. Each blocker needs a named test or dispute evidence.'
    );
  }
  prior.responses = responses;
  const checks = text
    .split(/\r?\n/)
    .filter(line => /^checks:/i.test(line.trim()));
  prior.checksPassed =
    checks.length === 1 && checks[0].trim() === 'Checks: passed';
  if (
    !responses.some(item => item.status === 'disputed') &&
    data.history.some(r => r.reviewedSha === work.metadata.commit)
  ) {
    return escalate(ctx, 'Fix returned a previously reviewed commit.');
  }
  return review(ctx);
}

/** @param {Context} ctx - Locked series
 * @param {Round} round - Parsed attempt */
function validRulings({ data }, round) {
  const disputes =
    data.history
      .findLast(r => r.reviewedSha)
      ?.responses?.filter(item => item.status === 'disputed') ?? [];
  if (!disputes.length) {
    return true;
  }
  round.rulings = outcomes(
    round.report,
    disputes.map(item => item.id),
    true
  );
  return (
    round.rulings &&
    round.rulings.filter(item => item.status === 'upheld').length <=
      round.blockers.length
  );
}

/** @param {Context} ctx - Locked work
 * @param {Job} job - Latest review */
export async function decide(ctx, job) {
  const { work, data, deps } = ctx;
  const head = work.metadata.commit;
  const report = await resultText(ctx, job);
  const parsed = structuredVerdict(report, head, job.metadata.baseCommit);
  /** @type {Round} */
  const round = {
    ...parsed,
    reviewId: job.id,
    workId: work.id,
    head,
    report,
    provider: job.provider,
    model: job.model,
  };
  for (const id of new Set([work.id, ctx.root.id])) {
    await inheritContext(deps, id, new Set([job.id]));
  }
  if (
    job.state !== 'succeeded' ||
    !parsed.reviewedSha ||
    job.metadata.reviewedSha !== head ||
    job.metadata.reviewCommit !== head ||
    (work.metadata.mergeSource &&
      job.metadata.mergeSource !== work.metadata.mergeSource) ||
    !validRulings(ctx, round)
  ) {
    data.history.push({
      ...round,
      verdict: 'review failed',
      reviewedSha: null,
      blockers: [],
      minors: [],
    });
    data.failures = (data.failures ?? 0) + 1;
    if (data.failures >= 2) {
      return escalate(ctx, 'Reviewer failed twice.');
    }
    return review(ctx, true);
  }
  data.failures = 0;
  round.recurring = recurring(
    round.blockers,
    data.history.findLast(r => r.reviewedSha)
  );
  data.history.push(round);
  if (!round.blockers.length) {
    return approve(ctx, job);
  }
  const reason = await roundDecision(ctx);
  if (reason) {
    return escalate(ctx, reason);
  }
  return queueFix(ctx);
}
