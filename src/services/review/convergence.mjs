import { validateFindings } from '#src/review/contract.mjs';
import { describe, needsTriage, sweepSites } from '#src/review/convergence.mjs';
import {
  comparisonEvidence,
  isSerious,
  previousComparisonHead,
  reconcile,
  reproducedReleaseRule,
  triageReleaseContext,
  verifiedRegression,
} from '#src/review/reconcile.mjs';
import { toJson } from '#store/columns.mjs';

import { linkVerificationAliases, tracked } from './followup-match.mjs';
import { reconcileOpenOutcomes } from './followup-outcomes.mjs';
import { structuredVerdict } from './reports.mjs';

/** @import {Context} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import {Job} from '../types.d.ts' */
/** @import {FindingDecision} from '#src/review/convergence.mjs' */
/** @import {TriageEvidence} from '#src/review/triage.mjs' */

/** @param {Context} ctx - Locked work
 * @param {Job} job - Completed reviewer
 * @param {string} report - Reviewer output
 * @returns {Promise<Round>} Attempt with daemon decision */
export async function readRound(ctx, job, report) {
  const { work, data, policy, root } = ctx;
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
  const history = valid.filter(item => item.findings);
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
    const links = await tracked(
      ctx,
      findings.map(item => item.id)
    );
    await linkVerificationAliases(ctx, findings, links);
    round.findings = findings.map(item =>
      reconcile(item, history, {
        head,
        base: root.metadata.baseCommit,
        followupId: links.get(item.id),
      })
    );
    await reconcileOpenOutcomes(ctx, round);
    round.reviewedSha = String(head);
    summarize(round);
  }
  return round;
}

/** @param {Round} round - Effective review */
function summarize(round) {
  const decisions = round.findings ?? [];
  round.blockers = decisions.filter(item => item.blocks).map(describe);
  round.minors = decisions.filter(item => !item.blocks).map(describe);
  round.verdict = round.blockers.length ? 'CHANGES REQUESTED' : 'APPROVED';
}

/** Keep the pinned job and the series in agreement after each decision.
 * @param {Context} ctx - Locked series
 * @param {Job} job - Original review
 * @param {Round} round - Effective findings */
export async function persistReview({ deps }, job, round) {
  summarize(round);
  const { verdict, reviewedSha, blockers, minors } = round;
  Object.assign(job.metadata, {
    verdict,
    reviewedSha,
    blockers,
    minors,
    reviewBlocked: blockers.length > 0,
    classifiedReview: true,
  });
  await deps.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    toJson(job.metadata),
    job.id,
  ]);
}

/**
 * Record the sweep scope before dispatching more jobs.
 * @param {Context} ctx - Locked work
 * @param {Round} round - Valid attempt
 * @returns {boolean} Whether the loop should ask for a triage
 */
export function recordConvergence(ctx, round) {
  if (!round.findings) {
    return false;
  }
  const previous = ctx.data.history.filter(item => item.reviewedSha);
  round.sweep = sweepSites(previous.map(item => item.findings ?? []));
  const counts = previous
    .filter(item => item.findings)
    .map(item => item.blockers.length);
  return (
    !round.triage &&
    !round.findings.some(
      item =>
        item.blocks && (item.comparison || item.rule === 'previous-unfixed')
    ) &&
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

/** Apply the same confirmed-defect rules to both triage protocols.
 * @param {FindingDecision} item - Report and pinned comparison evidence
 * @param {NonNullable<TriageEvidence['answers']>[number]} answer - Independent assessment
 * @param {Round} round - Review being triaged
 * @param {{history:Round[],base?:string}} pins - Series history and original target pin
 * @returns {boolean} Whether the defect bars acceptance */
export function blocksTriageAcceptance(item, answer, round, { history, base }) {
  if (
    answer.reachable !== 'theoretical' &&
    answer.reachable !== 'multi-actor race' &&
    verifiedRegression(item, round, history, base)
  ) {
    return true;
  }
  const observation = comparisonEvidence(item, round.head).primary?.head;
  const reproduced =
    Boolean(answer.reproduction) ||
    (observation?.sha === round.head && observation.exit !== null
      ? observation.exit === 1
      : Boolean(item.reproduction));
  const { classes, second } = triageReleaseContext(item, round, history);
  return [...classes].some(kind => {
    const confirmed = { ...answer, class: kind };
    return (
      (answer.reachable !== 'theoretical' && isSerious(confirmed)) ||
      (reproduced && Boolean(reproducedReleaseRule(confirmed, second)))
    );
  });
}

/**
 * Requires an independent triage that lets every blocker ship.
 *
 * @param {Round|undefined} round - Recorded review and triage
 * @param {Round[]} history - Series history including this review
 * @param {string} [base] - Original target pin
 * @returns {boolean | undefined} Whether the change may ship, undefined without
 * triage
 */
export function canShipAfterTriage(round, history, base) {
  const evidence = round?.triage;
  const answers = evidence?.answers;
  const blockers = round?.findings?.filter(item => item.blocks) ?? [];
  if (
    !round ||
    !evidence ||
    !answers ||
    !blockers.length ||
    !independentReviewer(round, evidence)
  ) {
    return;
  }
  return blockers.every(item =>
    answers.some(
      answer =>
        answer.id === item.id &&
        !blocksTriageAcceptance(item, answer, round, { history, base }) &&
        ('ship' in answer
          ? answer.ship &&
            answers.length === blockers.length &&
            item.rule !== 'inconclusive'
          : answer.outcome === 'accepted-with-follow-up' &&
            item.rule === 'independent-follow-up')
    )
  );
}

/** @param {Context} ctx - Locked series
 * @param {string} kind - Child role
 * @param {Round|undefined} reviewed - Last completed review
 * @returns {Record<string,unknown>} Review history pins for the executor */
export function comparisonMetadata(ctx, kind, reviewed) {
  if (kind === 'fix' || kind === 'refresh') {
    return {
      originalBase: ctx.root.metadata.baseCommit,
      lastReviewed: reviewed?.head ?? null,
    };
  }
  if (
    kind === 'review' &&
    ctx.policy.convergence === 'converge' &&
    reviewed?.findings
  ) {
    return {
      comparisonHead:
        previousComparisonHead(ctx.data.history, ctx.work.metadata.commit) ??
        null,
    };
  }
  return {};
}
