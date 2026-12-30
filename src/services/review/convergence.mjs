import { validateFindings } from '#src/review/contract.mjs';
import {
  classify,
  describe,
  needsTriage,
  sweepSites,
} from '#src/review/convergence.mjs';

import { fileRound } from './followup-filing.mjs';
import { structuredVerdict } from './reports.mjs';

/** @import {Context} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import {Job} from '../types.d.ts' */

/** @param {Context} ctx - Locked work
 * @param {Job} job - Completed reviewer
 * @param {string} report - Reviewer output
 * @returns {Round} Attempt with daemon decision */
export function readRound({ work, data, policy }, job, report) {
  const head = work.metadata.commit;
  const parsed = structuredVerdict(report, head, job.metadata.baseCommit);
  /** @type {Round} */
  const round = {
    ...parsed,
    round:
      Number.isSafeInteger(job.metadata.reviewRound) &&
      job.metadata.reviewRound > 0
        ? job.metadata.reviewRound
        : data.history.filter(r => r.reviewedSha).length + 1,
    reviewId: job.id,
    finishedAt: job.finishedAt,
    workId: work.id,
    head,
    report,
    ...reviewerEvidence(job),
    policy: policy.convergence,
  };
  if (policy.convergence === 'strict') {
    return round;
  }
  const valid = data.history.filter(item => item.reviewedSha);
  const previous = valid.at(-1)?.findings ?? [];
  const { findings, reason, ignoredReviewFiles } = validateFindings(
    report,
    head,
    job.metadata.reviewFiles,
    job.metadata.baseCommit
  );
  round.reviewFailure = reason;
  round.ignoredReviewFiles = ignoredReviewFiles;
  round.reviewedSha = null;
  round.verdict = 'review failed';
  if (findings) {
    const prior = previous.filter(item => item.blocks);
    const first = !valid.some(item => item.findings);
    const decisions = findings.map(item => classify(item, first, prior));
    round.findings = decisions;
    round.blockers = decisions.filter(item => item.blocks).map(describe);
    round.minors = decisions.filter(item => !item.blocks).map(describe);
    round.reviewedSha = String(head);
    round.verdict = round.blockers.length ? 'CHANGES REQUESTED' : 'APPROVED';
  }
  return round;
}

/**
 * Persist the decision and the sweep scope before dispatching more jobs.
 * @param {Context} ctx - Locked work
 * @param {Round} round - Valid attempt
 * @returns {Promise<boolean>} Whether the loop should ask for a triage
 */
export async function recordConvergence(ctx, round) {
  if (!round.findings) {
    return false;
  }
  const previous = ctx.data.history.filter(item => item.reviewedSha);
  round.sweep = sweepSites(previous.map(item => item.findings ?? []));
  await fileRound(ctx, round);
  const counts = previous
    .filter(item => item.findings)
    .map(item => item.blockers.length);
  return (
    needsTriage(counts, Math.min(ctx.policy.softLimit, ctx.policy.maxRounds)) &&
    previous.at(-2)?.triage === undefined
  );
}

/**
 * Records which target actually ran the review.
 *
 * @param {Job} job - Completed reviewer
 * @returns {{ provider: string, model: string | null, accountId: string | null
 * }} The provider, model and account that ran
 */
export function reviewerEvidence(job) {
  return {
    provider: job.provider,
    model: typeof job.metadata.model === 'string' ? job.metadata.model : null,
    accountId:
      typeof job.metadata.reviewAccountId === 'string'
        ? job.metadata.reviewAccountId
        : null,
  };
}

/**
 * Tells whether two targets differ in provider, model or account.
 *
 * @param {Partial<ReturnType<typeof reviewerEvidence>>} original - Executed review target
 * @param {Partial<ReturnType<typeof reviewerEvidence>>} candidate - Other target
 * @returns {boolean} Whether the two are independent
 */
export function independentReviewer(original, candidate) {
  return Boolean(
    (original.provider &&
      candidate.provider &&
      original.provider !== candidate.provider) ||
    (original.model && candidate.model && original.model !== candidate.model) ||
    (original.accountId &&
      candidate.accountId &&
      original.accountId !== candidate.accountId)
  );
}

/**
 * Requires an independent triage that lets every blocker ship.
 *
 * @param {Round|undefined} round - Recorded review and triage
 * @returns {boolean | undefined} Whether the change may ship, undefined without
 * triage
 */
export function canShipAfterTriage(round) {
  const evidence = round?.triage;
  return (
    evidence &&
    independentReviewer(round, evidence) &&
    evidence.answers?.length === round.blockers.length &&
    evidence.answers.every(item => item.ship)
  );
}

/** @param {Context['data']} data - Series awaiting reviewer evidence
 * @returns {'tie-break' | 'reviewing'} A disputed blocker makes the next review
 * a tie-break. */
export function reviewStage(data) {
  const tie = data.history
    ?.findLast(r => r.reviewedSha)
    ?.responses?.some(item => item.status === 'disputed');
  return tie ? 'tie-break' : 'reviewing';
}
