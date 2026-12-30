import { conflict, hasErrorCode, isVespiaryError } from '#core/errors.mjs';
import { queueAddress } from '#git/branches/work-target.mjs';
import { assertIdle } from '#git/queue/edit-entry.mjs';
import { addReviewed } from '#git/queue/enrollment-commands.mjs';
import { checkAddition } from '#git/queue/hygiene.mjs';
import { digest, policyFor as queuePolicy } from '#git/queue/policy.mjs';
import { approves, reviewExpired } from '#git/queue/review-approval.mjs';
import {
  landingHead,
  laneWithPolicy,
  sourceBranch,
} from '#git/queue/state.mjs';
import { advertisedReviewTip } from '#git/review-target.mjs';

import { workRoot } from '../decisions.mjs';
import { get as getJob } from '../job-read.mjs';
import { latestRound } from '../merge-policy.mjs';
import { outsideQueue, workBases } from '../work-base.mjs';
import { partialFixReview } from './children.mjs';
import { canShipAfterTriage } from './convergence.mjs';
import { latestPinnedReview } from './dispatch.mjs';
import { policyFor } from './policy.mjs';
import { summary } from './prompts.mjs';
import { decisionDetails } from './rounds.mjs';
import { sha } from './verdict.mjs';

/** @import {TargetDeps} from '#git/review-target.mjs' */
/** @import {Context,Series} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import {Approval,ApprovalsDeps,Job,ServiceDeps} from '../types.d.ts' */
/** @typedef {Pick<Context,'root'|'work'|'project'> & {deps:ServiceDeps & TargetDeps & Pick<ApprovalsDeps,'kv'>}} ReviewContext */

/**
 * Match owner actions to the evidence for the current work.
 * @param {Pick<Context,'work'|'data'|'policy'> & {deps:ServiceDeps}} ctx - Locked work
 * @returns {Promise<{ land?: Job, another?: 'review' | 'fix', sweep?: boolean
 * }>} The choices open to the owner
 */
export async function available(ctx) {
  const { work, data, policy } = ctx;
  const head = work.metadata.commit;
  if (!policy.enabled || !sha.safeParse(head).success) {
    return {};
  }
  const previous = data.history.at(-1);
  const eligible =
    previous?.policy !== 'converge' ||
    canShipAfterTriage(previous, data.history);
  const pinned = await reviewForDecision(ctx, previous);
  const land = eligible ? pinned : undefined;
  const another = nextRound(policy, previous, pinned);
  return {
    land,
    another,
    sweep: another === 'fix' && Boolean(previous?.findings?.length),
  };
}

/** @param {Context['policy']} policy - Current policy
 * @param {Round|undefined} previous - Last round
 * @param {Job|undefined} pinned - Current review
 * @returns {'review'|'fix'|undefined} Next available round */
function nextRound(policy, previous, pinned) {
  if (!previous?.blockers.length) {
    return 'review';
  }
  if (policy.autoFix) {
    return 'fix';
  }
  if (pinned && previous.findings?.some(item => item.rule === 'inconclusive')) {
    return 'review';
  }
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

/** Check the same published head, review evidence and queue before offering
 * acceptance and again under lock when the owner answers.
 * @param {ReviewContext} ctx - Current work
 * @param {Job} review - Latest pinned review */
export async function checkQueue({ deps, root, project, work }, review) {
  await landingHead(project, work, latestRound.bind(null, deps));
  if (
    !approves(review, work.metadata, true) ||
    root.projectId !== work.projectId ||
    (root.metadata.mergeSource &&
      root.metadata.mergeSource !== digest(project.source)) ||
    (work.id !== root.id &&
      work.createdBy === 'review-autopilot' &&
      (!sha.safeParse(root.metadata.baseCommit).success ||
        partialFixReview({ root, work }, review)))
  ) {
    throw conflict(
      'Request a fresh review of the complete change on this head.'
    );
  }
  const ctx = { services: deps };
  const queue = await queuePolicy(ctx, project);
  const bases = await workBases(deps, project, [work.id]);
  const base = bases.get(work.id);
  const address = base && queueAddress(queue.bases, base);
  if (!address) {
    throw conflict(
      outsideQueue(base, queue.bases) ?? 'Choose a configured base'
    );
  }
  const { lane, policy } = await laneWithPolicy(ctx, project, address, {
    autopilot: true,
  });
  assertIdle(lane.entries);
  const proposed = structuredClone(lane);
  addReviewed(proposed.entries, work, review, {
    action: 'add',
    id: work.id,
    requester: 'merge-queue',
    people: [],
  });
  const jobs = {
    get: getJob.bind(null, deps),
    workRoot: workRoot.bind(null, deps),
  };
  const entry = await checkAddition({ services: { jobs } }, proposed, work);
  if (reviewExpired(deps.clock.now(), entry.reviewedAt, policy.staleDays)) {
    throw conflict(
      `Review older than ${policy.staleDays} days. Request a fresh review.`
    );
  }
}

/** @param {ReviewContext['project']} project - Remote identity
 * @param {Job} work - Pinned branch and head
 * @returns {string} Identity to recheck after reading the remote */
const sourcePin = (project, work) =>
  JSON.stringify([
    project.id,
    project.source,
    work.id,
    sourceBranch(work),
    work.metadata.commit,
  ]);

/** @typedef {{pin:string,tip:string|null|undefined,target?:string|null}} SourceObservation */

/** @param {ReviewContext} ctx - Published work
 * @returns {Promise<SourceObservation>} Remote observation */
export async function probeSource({ deps, project, work }) {
  const branch = sourceBranch(work);
  if (!branch) {
    return { pin: sourcePin(project, work), tip: undefined };
  }
  const tip = await advertisedReviewTip(deps, project, branch);
  const queue = await queuePolicy({ services: deps }, project);
  const bases = await workBases(deps, project, [work.id]);
  const base = bases.get(work.id);
  const address = base && queueAddress(queue.bases, base);
  let target;
  if (address) {
    target = await advertisedReviewTip(deps, project, address);
  }
  return { pin: sourcePin(project, work), tip, target };
}

/** @param {ReviewContext} ctx - Current work
 * @param {Awaited<ReturnType<typeof probeSource>>|undefined} source - Remote observation */
export function assertSource({ project, work }, source) {
  if (source?.pin !== sourcePin(project, work) || source.tip === undefined) {
    throw conflict(
      'Could not verify the reviewed source branch. Check the remote and try again.'
    );
  }
  if (source.tip !== work.metadata.commit) {
    throw conflict(
      source.tip === null ? 'Source branch deleted.' : 'Reviewed branch moved.'
    );
  }
  if (!source.target) {
    throw conflict(
      source.target === null
        ? 'Target branch deleted.'
        : 'Could not verify the target branch. Check the remote and try again.'
    );
  }
}

/** Resolve the same pending work for display and the decision's remote probe.
 * @param {ApprovalsDeps} deps - Current projects and jobs
 * @param {Approval} approval - Review request
 * @returns {Promise<ReviewContext & {deps:ApprovalsDeps,data:Series}>} Current review work */
export async function pendingReview(deps, approval) {
  if (!approval.jobId) {
    throw conflict('Review decision is unavailable.');
  }
  const root = await getJob(deps, approval.jobId);
  const data = root.autopilot;
  if (
    !data?.history ||
    !data.workId ||
    data.approvalId !== approval.id ||
    data.workId !== approval.detail.workId ||
    data.reviewId !== approval.detail.reviewId
  ) {
    throw conflict('Review decision is unavailable.');
  }
  const work = await getJob(deps, data.workId);
  const project = await deps.projects.get(work.projectId, { idOnly: true });
  return {
    deps,
    root,
    work,
    project,
    data: { ...data, workId: data.workId, history: data.history },
  };
}

/**
 * Refresh a pending review card when the queue or publication changed.
 * @param {ApprovalsDeps} deps - Current settings and jobs
 * @param {Approval} approval - Visible request
 * @returns {Promise<Approval>} The choices that still apply
 */
export async function reviewOffer(deps, approval) {
  if (approval.requestedBy !== 'review-autopilot') {
    return approval;
  }
  try {
    const ctx = await pendingReview(deps, approval);
    return await refreshOffer(ctx, approval);
  } catch (error) {
    if (
      !hasErrorCode(error, 'E_NOT_FOUND') &&
      !hasErrorCode(error, 'E_CONFLICT')
    ) {
      throw error;
    }
    return {
      ...approval,
      summary:
        'Review decision is unavailable. The project or work is missing or the review changed.',
      detail: { ...approval.detail, options: [], choices: [] },
    };
  }
}

/** @param {Awaited<ReturnType<typeof pendingReview>>} ctx - Visible review
 * @param {Approval} approval - Pending request
 * @returns {Promise<Approval>} Current offer */
async function refreshOffer(ctx, approval) {
  const { deps, work, project, data } = ctx;
  const policy = await policyFor(deps.settings, project);
  policy.convergence = data.policy ?? policy.convergence;
  const actions = await available({ deps, work, policy, data });
  if (work.metadata.commit !== approval.detail.head) {
    delete actions.land;
  }
  const offer = await describeChoices(
    ctx,
    data.reason ?? 'Review needs an owner decision.',
    actions,
    { data, live: true }
  );
  return {
    ...approval,
    summary: offer.summary,
    detail: { ...approval.detail, ...offer.detail },
  };
}

/** Describe only choices the queue can take at the time of the request or read.
 * @param {ReviewContext} ctx - Current work
 * @param {string} reason - Escalation trigger
 * @param {Awaited<ReturnType<typeof available>>} actions - Eligible choices
 * @param {{data:Series, live?:boolean}} view - Reviewed rounds and whether to verify the remote
 * @returns {Promise<{summary:string,detail:Record<string,unknown>}>} Current offer */
async function describeChoices(ctx, reason, actions, { data, live }) {
  const { work } = ctx;
  const head = work.metadata.commit;
  let blocked;
  if (actions.land) {
    try {
      await checkQueue(ctx, actions.land);
      if (live) {
        const source = await probeSource(ctx);
        assertSource(ctx, source);
      } else {
        blocked =
          'Open this request to verify the source branch before accepting findings.';
      }
    } catch (error) {
      if (
        !isVespiaryError(error) ||
        !['E_CONFLICT', 'E_NOT_FOUND'].includes(error.code)
      ) {
        throw error;
      }
      blocked = `Cannot queue this commit. ${error.message}`;
    }
  }
  const choices = [
    ...(actions.land && !blocked ? ['land'] : []),
    ...(actions.another ? ['another', 'three'] : []),
    ...(actions.sweep ? ['sweep'] : []),
    'cancel',
  ];
  const options = choices.map(
    choice =>
      ({
        land: 'accept findings with a passkey, file follow-ups and queue this commit',
        sweep: 'class sweep',
        another: 'one more round',
        three: 'three more rounds',
        cancel: 'cancel',
      })[choice]
  );
  const details = decisionDetails(data, Boolean(actions.another));
  return {
    summary: `${reason} ${blocked ? `${blocked} ` : ''}Blockers: ${details.trend.slice(-20).join(' → ') || 'unknown'}. ${details.recommendation} Review ${work.branch} at ${head}. Choices: ${options.join(', ')}.`,
    detail: { ...details, options, choices },
  };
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
export async function ownerRequest(ctx, reason, actions, ruleId) {
  const { deps, data, work, root } = ctx;
  const offer = await describeChoices(ctx, reason, actions, { data });
  const history = summary(data.history);
  const head = work.metadata.commit;
  return deps.approvals.create(
    {
      kind: 'approval',
      requestedBy: 'review-autopilot',
      jobId: root.id,
      timeoutSec: 86400,
      summary: offer.summary,
      detail: {
        ...offer.detail,
        ...(ruleId && { standingRuleId: ruleId }),
        history,
        workId: work.id,
        head,
        reviewId: data.reviewId,
        minors: data.history.flatMap(r => r.minors),
        report: data.history.at(-1)?.report,
        triage: data.history.at(-1)?.triage,
        uncertain: data.history
          .at(-1)
          ?.findings?.filter(item => item.rule === 'inconclusive'),
      },
    },
    { system: true, silent: Boolean(ruleId) }
  );
}
