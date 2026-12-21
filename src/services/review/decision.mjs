import { inheritContext } from '../queue/continuation.mjs';
import { recurring } from './consolidation.mjs';
import {
  independentReviewer,
  readRound,
  recordConvergence,
} from './convergence.mjs';
import { queueFix } from './dispatch.mjs';
import { approve, escalate, requestReview, requestTriage } from './owner.mjs';
import { outcomes } from './reports.mjs';
import { failedReview } from './retry.mjs';
import { roundDecision } from './rounds.mjs';

/** @import {Context} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */
/** @import {Job} from '../types.d.ts' */

/** @param {Context} ctx - Locked series
 * @param {Job} job - Finished attempt */
export async function resultText({ deps }, job) {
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
    return requestReview(ctx);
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
  if (prior.sweep?.length && !hasSweepCoverage(text, prior.sweep)) {
    return escalate(
      ctx,
      'Incomplete class sweep report. List each known site and its regression coverage.'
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
  return requestReview(ctx);
}

/** @param {Context} ctx - Locked series
 * @param {Round} round - Parsed attempt */
function validRulings({ data }, round) {
  const previous = data.history.findLast(r => r.reviewedSha);
  const disputes =
    previous?.responses?.filter(item => item.status === 'disputed') ?? [];
  if (!disputes.length) {
    return true;
  }
  if (!previous || !independentReviewer(previous, round)) {
    return false;
  }
  round.rulings = outcomes(
    round.report,
    disputes.map(item => item.id),
    true
  );
  const reported =
    round.findings?.filter(item => item.blocking).length ??
    round.blockers.length;
  return (
    round.rulings &&
    round.rulings.filter(item => item.status === 'upheld').length <= reported
  );
}

/** @param {Context} ctx - Locked work
 * @param {Job} job - Latest review */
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
  if (!validReview(sent, job, round)) {
    return failedReview(ctx, job, round);
  }
  data.failures = 0;
  delete data.contractFailures;
  delete data.retryAt;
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
 * @param {Round} round - Daemon verdict */
async function afterReview(ctx, job, round) {
  const triage = await recordConvergence(ctx, round);
  if (!round.blockers.length) {
    return approve(ctx, job);
  }
  if (triage) {
    return requestTriage(ctx);
  }
  const reason = await roundDecision(ctx);
  if (reason) {
    return escalate(ctx, reason);
  }
  return queueFix(ctx);
}

/** @param {Context} ctx - Locked work
 * @param {Job} job - Latest reviewer
 * @param {Round} round - Parsed attempt */
function validReview(ctx, job, round) {
  const { work, policy } = ctx;
  const head = work.metadata.commit;
  return (
    job.state === 'succeeded' &&
    Boolean(round.reviewedSha) &&
    (policy.convergence === 'converge' || job.metadata.reviewedSha === head) &&
    job.metadata.reviewCommit === head &&
    (!work.metadata.mergeSource ||
      job.metadata.mergeSource === work.metadata.mergeSource) &&
    validRulings(ctx, round)
  );
}

/** @param {string} report - Fix outcome
 * @param {NonNullable<Round['sweep']>} sites - Known sweep sites */
function hasSweepCoverage(report, sites) {
  const lines = new Set(report.split(/\r?\n/).map(line => line.trim()));
  return sites.every(({ location }) =>
    lines.has(`Sweep site: ${location.file}#${location.symbol}`)
  );
}
