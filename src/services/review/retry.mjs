import { missingLockEntry } from '#core/lockfile.mjs';
import { VERSION } from '#core/version.mjs';
import { digest } from '#git/queue/policy.mjs';

import { endAlerts } from '../alert-lifecycle.mjs';
import { MAX_CONNECTION_REQUEUES } from '../constants.mjs';
import { latestRound } from '../merge-policy.mjs';
import { matchingRule, standingReasons } from '../standing-approvals.mjs';
import { latestPinnedReview, queueFix, reviewStage } from './dispatch.mjs';
import { escalate, requestReview, requestTriage } from './owner.mjs';
import { retireParked, save } from './state.mjs';

/** @import { Round } from './prompts.mjs' */
/** @import {Context} from './autopilot.mjs' */
/** @import {Job} from '../types.d.ts' */

/** Retry infrastructure failures independently of the review round budget.
 * @param {Context} ctx - Locked work
 * @param {Job} job - Failed review
 * @param {Round} [round] - Ordinary or tie-break attempt, absent for triage
 * @returns {Promise<void>} Settles once the retry or the stuck state is stored.
 */
export async function failedReview(ctx, job, round) {
  const { data, deps } = ctx;
  if (data.retryAt) {
    delete data.retryAt;
    await retireParked(ctx, job);
    return round ? requestReview(ctx, true) : requestTriage(ctx);
  }
  const key = round ? 'failures' : 'triageFailures';
  const failures = (data[key] ?? 0) + 1;
  data[key] = failures;
  if (round) {
    data.history.push({
      reviewId: job.id,
      workId: round.workId,
      head: round.head,
      finishedAt: round.finishedAt,
      verdict: 'review failed',
      reviewedSha: null,
      reviewFailure:
        job.state === 'succeeded' ? round.reviewFailure : failureReason(job),
      blockers: [],
      minors: [],
    });
    if (job.state === 'succeeded') {
      data.contractFailures = (data.contractFailures ?? 0) + 1;
    }
  }
  const spent = spentRetries(job, failures);
  if (spent) {
    await retireParked(ctx, job);
    delete data.triageId;
    if (round) {
      const continued = await standingEscalation(ctx);
      if (continued) {
        return;
      }
    }
    return exhausted(ctx, job, spent, round);
  }
  data.retryAt = deps.clock.now() + 15000 * 2 ** (failures - 1);
  return save(ctx, round ? reviewStage(data) : 'triage');
}

/** A job that lost its nodes ran often enough: a new one would get free retries
 * of its own.
 * @param {Job} job - Failed attempt
 * @param {number} failures - How many failed in a row
 * @returns {string|undefined} What it used up, or nothing while a new job may follow */
function spentRetries(job, failures) {
  const losses = job.metadata.lostOn?.length;
  if (losses >= MAX_CONNECTION_REQUEUES) {
    return `${losses} lost connections`;
  }
  return failures >= 3 ? 'two retries' : undefined;
}

/** Let an owner-authorized rule continue after the retries ran out.
 * @param {Context} ctx - Locked work
 * @returns {Promise<boolean>} Whether the series was escalated */
async function standingEscalation(ctx) {
  const { data, deps, work } = ctx;
  const reason =
    standingReasons[
      (data.contractFailures ?? 0) >= 2
        ? 'structured-invalid'
        : 'reviewer-failed'
    ];
  const rule = await matchingRule(
    deps,
    reason,
    work.projectId,
    data.history.length
  );
  if (rule) {
    await escalate(ctx, reason);
  }
  return Boolean(rule);
}

/** @param {Job} job - Failed attempt
 * @param {Round} [round] - Reviewer evidence
 * @returns {string} Why the attempt did not count.
 */
function failureReason(job, round) {
  if (job.state !== 'succeeded') {
    return job.error ?? `Reviewer job state is ${job.state}.`;
  }
  return round?.reviewFailure
    ? `Invalid review output. ${round.reviewFailure}`
    : (job.error ?? 'Invalid review output.');
}

/** @param {Context} ctx - Current project
 * @returns {string} Setup identity without publishing the setup command */
const setupOf = ({ project }) =>
  digest(JSON.stringify([project.setupCommand, project.reviewInstall]));

/** @param {Context} ctx - Locked series
 * @returns {Promise<boolean>} Whether a fix took over */
async function repairLock(ctx) {
  const { data, policy } = ctx;
  if (
    !policy.autoFix ||
    data.lockfileFix ||
    data.history.length >= (data.standingLimit ?? Infinity)
  ) {
    return false;
  }
  const id = ctx.work.id;
  data.lockfileFix = id;
  delete data.reason;
  await queueFix(ctx);
  if (data.workId !== id) {
    return true;
  }
  delete data.lockfileFix;
  return false;
}

/** Reopen only the exhausted attempt. A later manual review or new work
 * owns the decision, even if it has no verdict yet.
 * @param {Context} ctx - Locked series after landing and replacement checks
 * @param {boolean} stale - Git confirmed a conflict with the target */
export async function recoverReview(ctx, stale) {
  const { data, deps } = ctx;
  const last = data.history.at(-1);
  if (!last || !eligible(ctx, last)) {
    return;
  }
  const lock = missingLockEntry(last.reviewFailure);
  const changed =
    data.failureVersion !== VERSION || data.failureSetup !== setupOf(ctx);
  if (!stale && (data.recoveryTried || (!lock && !changed))) {
    return;
  }
  const current = await stillFailed(ctx, last);
  if (!current) {
    return;
  }
  if (stale) {
    await endAlerts(
      deps,
      { kind: 'review.autopilot', jobId: ctx.root.id, status: 'stuck' },
      'Work conflicts with the target'
    );
    data.reason =
      'This work is stale. After two failed review retries, Git found a conflict with the target. Submit a rebased change for review.';
    await save(ctx, 'blocked', data.reason);
    return;
  }
  if (lock) {
    const repairing = await repairLock(ctx);
    if (repairing) {
      return;
    }
  }
  if (!changed) {
    return;
  }
  await endAlerts(
    deps,
    { kind: 'review.autopilot', jobId: ctx.root.id, status: 'stuck' },
    'Retrying after a setup or version change'
  );
  data.recoveryTried = true;
  data.failures = Math.max(3, data.failures ?? 0);
  delete data.reason;
  await requestReview(ctx, true);
}

/** @param {Context} ctx - Locked series
 * @param {Round} last - Exhausted attempt
 * @returns {Promise<boolean>} Whether this remains the pinned review */
async function stillFailed({ deps, work }, last) {
  const latest = await latestPinnedReview(deps, work);
  const current = await latestRound(deps, work);
  return (
    current.id === work.id &&
    latest?.id === last.reviewId &&
    ['failed', 'cancelled'].includes(latest.state)
  );
}

/** @param {Context} ctx - Locked series
 * @param {Round} last - Last failed attempt
 * @returns {boolean} Whether the same work still needs a review */
function eligible({ work, data }, last) {
  return !(
    last.verdict !== 'review failed' ||
    last.head !== work.metadata.commit ||
    last.workId !== work.id ||
    data.reviewId !== last.reviewId ||
    data.approvalId ||
    data.triageId ||
    work.state !== 'succeeded' ||
    data.dismissed
  );
}

/** @param {Context} ctx - Locked series
 * @param {Job} job - Last attempt
 * @param {string} spent - Exhausted budget
 * @param {Round} [round] - Absent for triage
 * @returns {Promise<void>} Terminal outcome or repair */
async function exhausted(ctx, job, spent, round) {
  const { data, deps } = ctx;
  if (round) {
    data.failureAt = job.finishedAt ?? deps.clock.now();
    data.failureVersion = VERSION;
    data.failureSetup = setupOf(ctx);
    if (missingLockEntry(job.error)) {
      const repairing = await repairLock(ctx);
      if (repairing) {
        return;
      }
    }
  }
  const stage = round ? 'Review infrastructure' : 'Independent triage';
  const tried = round && data.recoveryTried ? ' and one recovery attempt' : '';
  const action = round
    ? ' Request a new review once the problem is fixed.'
    : '';
  return save(
    ctx,
    'stuck',
    `${stage} failed after ${spent}${tried}. ${failureReason(job, round)}${action}`
  );
}

/** @param {Context} ctx - Failed lockfile repair
 * @returns {Promise<void>} A single alert after the writer failed */
export async function lockRepairFailed(ctx) {
  await retireParked(ctx, ctx.work);
  const last = ctx.data.history.at(-1);
  if (last && last.workId === ctx.data.lockfileFix) {
    ctx.data.workId = last.workId;
    ctx.data.reviewId = last.reviewId;
  }
  return save(
    ctx,
    'stuck',
    `Review setup failed after two retries. The lockfile fix also failed. ${ctx.work.error ?? ''} Repair the branch lockfile before requesting a review.`
  );
}
