import { conflict, hasErrorCode, isVespiaryError } from '#core/errors.mjs';
import {
  qualifiedBranchName,
  queueAddress,
} from '#git/branches/work-target.mjs';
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

/** Resolve the branch the queue would actually land this work on.
 * @param {ReviewContext} ctx - Current work
 * @returns {Promise<string>} Configured queue address */
async function queueTarget({ deps, project, work }) {
  const queue = await queuePolicy({ services: deps }, project);
  const bases = await workBases(deps, project, [work.id]);
  const base = bases.get(work.id);
  const address = base && queueAddress(queue.bases, base);
  if (!address) {
    throw conflict(
      outsideQueue(base, queue.bases) ?? 'Choose a configured base'
    );
  }
  return address;
}

/** Check the same published head, review evidence and queue before offering
 * acceptance and again under lock when the owner answers.
 * @param {ReviewContext} ctx - Current work
 * @param {Job} review - Latest pinned review
 * @returns {Promise<string>} Exact target branch */
export async function checkQueue(ctx, review) {
  const { deps, root, project, work } = ctx;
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
  const address = await queueTarget(ctx);
  const { lane, policy } = await laneWithPolicy(
    { services: deps },
    project,
    address,
    { autopilot: true }
  );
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
  return qualifiedBranchName(address);
}

/** @param {ReviewContext['project']} project - Remote identity
 * @param {Job} work - Pinned branch and head
 * @param {string} target - Configured target branch
 * @returns {string} Identity to recheck after reading the remote */
const branchPin = (project, work, target) =>
  JSON.stringify([
    project.id,
    project.source,
    work.id,
    sourceBranch(work),
    work.metadata.commit,
    target,
  ]);

/** @typedef {{pin:string,sourceTip:string|null|undefined,targetTip:string|null|undefined}} BranchObservation */

/** @param {ReviewContext} ctx - Published work
 * @param {string} [target] - Exact target if queue eligibility was checked
 * @returns {Promise<BranchObservation>} Remote observation */
export async function probeBranches(ctx, target) {
  const { deps, project, work } = ctx;
  let base = target;
  if (base === undefined) {
    const address = await queueTarget(ctx);
    base = qualifiedBranchName(address);
  }
  const branch = sourceBranch(work);
  const pin = branchPin(project, work, base);
  const [sourceTip, targetTip] = await Promise.all([
    branch && advertisedReviewTip(deps, project, branch),
    advertisedReviewTip(deps, project, base),
  ]);
  return { pin, sourceTip, targetTip };
}

/** @param {ReviewContext} ctx - Current work
 * @param {string} target - Current configured target
 * @param {BranchObservation|undefined} observation - Remote observation */
export function assertBranches({ project, work }, target, observation) {
  if (observation?.pin !== branchPin(project, work, target)) {
    throw conflict(
      'The review branches changed. Reopen the request and try again.'
    );
  }
  const { sourceTip, targetTip } = observation;
  if (sourceTip === undefined) {
    throw conflict(
      'Could not verify the reviewed source branch. Check the remote and try again.'
    );
  }
  if (sourceTip !== work.metadata.commit) {
    throw conflict(
      sourceTip === null ? 'Source branch deleted.' : 'Reviewed branch moved.'
    );
  }
  if (!targetTip) {
    throw conflict(
      targetTip === null
        ? `Target branch ${target} is missing or symbolic.`
        : `Could not verify target branch ${target}. Check the remote and try again.`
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
 * @param {boolean} [live] - Verify branches when opening a single request
 * @returns {Promise<Approval>} The choices that still apply
 */
export async function reviewOffer(deps, approval, live = true) {
  if (approval.requestedBy !== 'review-autopilot') {
    return approval;
  }
  try {
    const ctx = await pendingReview(deps, approval);
    return await refreshOffer(ctx, approval, live);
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
      detail: {
        ...approval.detail,
        options: [],
        choices: [],
        reviewBranchesPending: false,
      },
    };
  }
}

/** @param {Awaited<ReturnType<typeof pendingReview>>} ctx - Visible review
 * @param {Approval} approval - Pending request
 * @param {boolean} live - Whether to verify branches remotely
 * @returns {Promise<Approval>} Current offer */
async function refreshOffer(ctx, approval, live) {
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
    { data, live }
  );
  return {
    ...approval,
    summary: offer.summary,
    detail: {
      ...approval.detail,
      ...offer.detail,
      reviewBranchesPending: offer.reviewBranchesPending,
    },
  };
}

/** Describe only choices the queue can take at the time of the request or read.
 * @param {ReviewContext} ctx - Current work
 * @param {string} reason - Escalation trigger
 * @param {Awaited<ReturnType<typeof available>>} actions - Eligible choices
 * @param {{data:Series, live?:boolean}} view - Reviewed rounds and whether to verify the remote
 * @returns {Promise<{summary:string,detail:Record<string,unknown>,reviewBranchesPending:boolean}>} Current offer */
async function describeChoices(ctx, reason, actions, { data, live }) {
  const { work } = ctx;
  const head = work.metadata.commit;
  let blocked;
  let reviewBranchesPending = false;
  if (actions.land) {
    try {
      const target = await checkQueue(ctx, actions.land);
      if (live) {
        const branches = await probeBranches(ctx, target);
        assertBranches(ctx, target, branches);
      } else {
        reviewBranchesPending = true;
        blocked =
          'Open this request to verify the source and target branches before accepting findings.';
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
    reviewBranchesPending,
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
      },
    },
    { system: true, silent: Boolean(ruleId) }
  );
}
