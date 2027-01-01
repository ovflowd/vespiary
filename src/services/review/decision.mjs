import { testPath } from '#src/review/convergence.mjs';
import { toJson } from '#store/columns.mjs';

import { inheritContext } from '../queue/continuation.mjs';
import { declinedProviders, partialFixReview } from './children.mjs';
import { mentionedFiles, recurring } from './consolidation.mjs';
import {
  independentReviewer,
  readRound,
  recordConvergence,
} from './convergence.mjs';
import { queueFix } from './dispatch.mjs';
import {
  approve,
  escalate,
  goOn,
  requestReview,
  requestTriage,
} from './owner.mjs';
import { outcomes } from './reports.mjs';
import { failedReview } from './retry.mjs';
import { selfExtends } from './rounds.mjs';
import { retireParked, save } from './state.mjs';

/** @import {Context} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import {Job} from '../types.d.ts' */

/** @param {Context} ctx - Locked series
 * @param {Job} job - Finished attempt
 * @returns {Promise<string>} Full report, falling back to the summary. */
export async function resultText({ deps }, job) {
  const row = await deps.store.get(
    'SELECT text FROM job_results WHERE job_id=?',
    [job.id]
  );
  return String(row?.text ?? job.resultSummary ?? '');
}

/** A fix without changes can still dispute its blockers, so only the first
 * round counts.
 * @param {Context} ctx - Locked series
 * @returns {boolean} Whether the work ends on the commit it started from */
const changedNothing = ({ root, work }) =>
  work.id === root.id &&
  work.metadata.committed === false &&
  work.metadata.commit === work.metadata.baseCommit;

/** @param {Context} ctx - Locked series
 * @returns {Promise<void>} Settles once the series has moved on from the fix. */
export async function verifyFix(ctx) {
  const { data, work } = ctx;
  if (changedNothing(ctx)) {
    return save(
      ctx,
      'stopped',
      'The job changed nothing, so there is nothing to review.',
      true
    );
  }
  if (data.baseRefreshId === work.id) {
    delete data.reason;
    return requestReview(ctx);
  }
  const prior = data.history.findLast(r => r.reviewedSha);
  const { testsOnlyFix, testsKept } = work.metadata;
  if (testsOnlyFix === true && !(testsKept === true && testBlockers(prior))) {
    return escalate(
      ctx,
      'The fix changed only tests or snapshots. Check that it corrects the reported behavior.'
    );
  }
  if (!prior) {
    return requestReview(ctx);
  }
  await inheritContext(ctx.deps, ctx.root.id, new Set([work.id]));
  const text = await resultText(ctx, work);
  const responses = outcomes(
    text,
    prior.blockers.map((_, i) => `B${i + 1}`)
  );
  const gap = reportGap(text, responses, prior);
  // The next review reads the code, so a gap needs no person while Vespiary
  // goes on by itself. A dispute has to be named: it needs another reviewer.
  if (
    gap &&
    (!selfExtends(ctx.policy) ||
      /^[^\S\r\n]*(?:[-*][^\S\r\n]+)?B\d+\b[^\w\r\n]*disputed/im.test(text))
  ) {
    return escalate(ctx, gap);
  }
  prior.responses = responses;
  const checks = text
    .split(/\r?\n/)
    .filter(line => /^checks:/i.test(line.trim()));
  prior.checksPassed =
    work.metadata.gatePassed === true ||
    (checks.length === 1 && checks[0].trim() === 'Checks: passed');
  if (
    !responses?.some(item => item.status === 'disputed') &&
    data.history.some(r => r.reviewedSha === work.metadata.commit)
  ) {
    return escalate(ctx, 'Fix returned a previously reviewed commit.');
  }
  return requestReview(ctx);
}

/** @param {string} text - Fix outcome
 * @param {Round['responses']} responses - Its outcomes, if all are named
 * @param {Round} prior - The review it answers
 * @returns {string | undefined} What the report leaves out */
function reportGap(text, responses, prior) {
  if (!responses) {
    return 'Incomplete fix report. Each blocker needs a named test or dispute evidence.';
  }
  if (prior.sweep?.length && !hasSweepCoverage(text, prior.sweep)) {
    return 'Incomplete class sweep report. List each known site and its regression coverage.';
  }
}

/** @param {Round|undefined} prior - Last complete review
 * @returns {boolean} Whether every effective blocker concerns a test */
function testBlockers(prior) {
  if (!prior?.blockers.length) {
    return false;
  }
  return prior.findings
    ? prior.findings
        .filter(item => item.blocks)
        .every(item => testPath(item.location.file))
    : prior.blockers.every(text => {
        const files = mentionedFiles(text);
        return files.length > 0 && files.every(testPath);
      });
}

/** @param {Context} ctx - Locked series
 * @param {Round} round - Parsed attempt
 * @returns {string | undefined} Why the dispute rulings are unacceptable, if
 * they are. */
function rulingFailure({ data }, round) {
  const previous = data.history.findLast(r => r.reviewedSha);
  const disputes =
    previous?.responses?.filter(item => item.status === 'disputed') ?? [];
  if (!disputes.length) {
    return;
  }
  if (!previous || !independentReviewer(previous, round)) {
    return 'Disputes require an independent reviewer.';
  }
  round.rulings = outcomes(
    round.report,
    disputes.map(item => item.id),
    true
  );
  const reported =
    round.findings?.filter(item => item.blocking).length ??
    round.blockers.length;
  if (!round.rulings) {
    return 'Expected one dismissal or upheld ruling per disputed blocker.';
  }
  if (
    round.rulings.filter(item => item.status === 'upheld').length > reported
  ) {
    return 'More disputes upheld than blockers reported.';
  }
}

/** @param {Context} ctx - Locked work
 * @param {Job} job - Latest review
 * @returns {Promise<void>} Settles once the verdict has been applied. */
export async function decide(ctx, job) {
  const { work, data, deps } = ctx;
  const report = await resultText(ctx, job);
  // A reviewer dispatched before an upgrade switched the mode reports in strict format.
  /** @type {Context} */
  const sent =
    job.id === data.strictReviewId
      ? { ...ctx, policy: { ...ctx.policy, convergence: 'strict' } }
      : ctx;
  delete data.strictReviewId;
  const round = readRound(sent, job, report);
  for (const id of new Set([work.id, ctx.root.id])) {
    await inheritContext(deps, id, new Set([job.id]));
  }
  if (job.error?.startsWith('blocked: stale base')) {
    return refreshReview(ctx, job);
  }
  if (partialFixReview(ctx, job)) {
    return requestReview(ctx, true);
  }
  round.reviewFailure = reviewFailure(sent, job, round);
  if (round.reviewFailure) {
    return failedReview(ctx, job, round);
  }
  if (round.findings) {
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
  data.failures = 0;
  delete data.contractFailures;
  delete data.retryAt;
  delete data.askReason;
  round.recurring = round.findings
    ? []
    : recurring(
        round.blockers,
        data.history.findLast(r => r.reviewedSha)
      );
  data.history.push(round);
  return afterReview(ctx, job, round);
}

/** @param {Context} ctx - Locked work
 * @param {Job} job - Latest reviewer
 * @param {Round} round - Daemon verdict
 * @returns {Promise<void>} Settles after approval, triage, escalation or a new
 * fix. */
async function afterReview(ctx, job, round) {
  const triage = await recordConvergence(ctx, round);
  if (!round.blockers.length) {
    return approve(ctx, job);
  }
  const rounds = ctx.data.history.filter(item => item.reviewedSha);
  const own = selfExtends(ctx.policy);
  if (
    !own &&
    ctx.policy.convergence === 'converge' &&
    ctx.data.roundLimit === undefined &&
    rounds.length > ctx.policy.softLimit
  ) {
    if (ctx.data.softLimitEscalated) {
      return save(
        ctx,
        'blocked',
        'Review soft limit is still exceeded. Resolve the remaining blockers before requesting another review.'
      );
    }
    ctx.data.softLimitEscalated = true;
    return escalate(
      ctx,
      `Review exceeded its soft limit of ${ctx.policy.softLimit} rounds. ${round.blockers.length} blocker(s) remain. Investigate the remaining root causes before continuing.`
    );
  }
  // While Vespiary goes on by itself, a triage now can only matter where it
  // may approve. Otherwise it waits until there is something to ask.
  if (triage && (!own || ctx.policy.autoShipWhenTriaged)) {
    return requestTriage(ctx);
  }
  return goOn(ctx);
}

/** @param {Context} ctx - Locked work
 * @param {Job} job - Latest reviewer
 * @param {Round} round - Parsed attempt
 * @returns {string | undefined} Why this attempt cannot count as a verdict, if
 * it cannot. */
function reviewFailure(ctx, job, round) {
  const { work, policy } = ctx;
  const head = work.metadata.commit;
  if (job.state !== 'succeeded') {
    return `Reviewer job state is ${job.state}.`;
  }
  if (declinedProviders(ctx.data).has(job.provider)) {
    return 'This provider declined the review. A different provider must review this commit.';
  }
  if (!round.reviewedSha) {
    return (
      round.reviewFailure ??
      (job.metadata.baseCommit !== head
        ? 'Reviewer checkout differs from the pinned head.'
        : 'Expected one final VERDICT line with the pinned commit and findings that agree with the verdict.')
    );
  }
  if (policy.convergence !== 'converge' && job.metadata.reviewedSha !== head) {
    return 'Recorded reviewedSha differs from the pinned head.';
  }
  if (job.metadata.reviewCommit !== head) {
    return 'Reviewer reviewCommit differs from the pinned head.';
  }
  if (
    work.metadata.mergeSource &&
    job.metadata.mergeSource !== work.metadata.mergeSource
  ) {
    return 'Reviewer mergeSource differs from the work source.';
  }
  return rulingFailure(ctx, round);
}

/** @param {string} report - Fix outcome
 * @param {NonNullable<Round['sweep']>} sites - Known sweep sites
 * @returns {boolean} Whether the report names every sweep site. */
function hasSweepCoverage(report, sites) {
  const lines = new Set(report.split(/\r?\n/).map(line => line.trim()));
  return sites.every(({ location }) =>
    lines.has(`Sweep site: ${location.file}#${location.symbol}`)
  );
}

/** @param {Context} ctx - Stale series
 * @param {Job} job - Pinned reviewer
 * @returns {Promise<void>} Settles once a base refresh is queued or the series
 * is blocked. */
export async function refreshReview(ctx, job) {
  const { data } = ctx;
  delete data.triageId;
  delete data.triageFailures;
  delete data.retryAt;
  data.failures = 0;
  await retireParked(ctx, job);
  return queueFix(ctx, true);
}
