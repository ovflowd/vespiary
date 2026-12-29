import { conflict, isVespiaryError } from '#core/errors.mjs';
import { assertIdle } from '#git/queue/edit-entry.mjs';
import { addReviewed } from '#git/queue/enrollment-commands.mjs';
import { checkAddition } from '#git/queue/hygiene.mjs';
import { digest } from '#git/queue/policy.mjs';
import { approves } from '#git/queue/review-approval.mjs';
import { landingHead, readLane } from '#git/queue/state.mjs';

import { workRoot } from '../decisions.mjs';
import { get as getJob } from '../job-read.mjs';
import { latestRound } from '../merge-policy.mjs';
import { partialFixReview } from './children.mjs';
import { canShipAfterTriage } from './convergence.mjs';
import { latestPinnedReview } from './dispatch.mjs';
import { policyFor } from './policy.mjs';
import { summary } from './prompts.mjs';
import { decisionDetails } from './rounds.mjs';
import { sha } from './verdict.mjs';

/** @import {Context,Series} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import {Approval,ApprovalsDeps,Job,ServiceDeps} from '../types.d.ts' */
/** @typedef {Pick<Context,'root'|'work'|'project'> & {deps:ServiceDeps & Pick<ApprovalsDeps,'settings'|'kv'>}} ReviewContext */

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
  const lane = await readLane({ services: deps }, project, undefined, {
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
  await checkAddition({ services: { jobs } }, proposed, work);
}

/**
 * Refresh a pending review card when the queue or publication changed.
 * @param {ApprovalsDeps} deps - Current settings and jobs
 * @param {Approval} approval - Visible request
 * @returns {Promise<Approval>} The choices that still apply
 */
export async function reviewOffer(deps, approval) {
  if (!approval.jobId || approval.requestedBy !== 'review-autopilot') {
    return approval;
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
    return approval;
  }
  const work = await getJob(deps, data.workId);
  const project = await deps.projects.get(work.projectId, { idOnly: true });
  const policy = await policyFor(deps.settings, project);
  const series = { ...data, workId: data.workId, history: data.history };
  const actions = await available({ deps, work, policy, data: series });
  if (work.metadata.commit !== approval.detail.head) {
    delete actions.land;
  }
  const offer = await describeChoices(
    { deps, root, work, project },
    data.reason ?? 'Review needs an owner decision.',
    actions,
    series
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
 * @param {Series} data - Reviewed rounds
 * @returns {Promise<{summary:string,detail:Record<string,unknown>}>} Current offer */
async function describeChoices(ctx, reason, actions, data) {
  const { work } = ctx;
  const head = work.metadata.commit;
  let blocked;
  if (actions.land) {
    try {
      await checkQueue(ctx, actions.land);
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
  const offer = await describeChoices(ctx, reason, actions, data);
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
