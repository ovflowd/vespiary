import { z } from 'zod';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { checkAnswer } from '#executor/conflict-hunks.mjs';
import { named, newReview } from '#executor/landing-rule.mjs';

import { MERGE_QUEUE_ACTOR, REPAIR_MAX_OUTPUT_TOKENS } from './constants.mjs';
import { otherReviewer, retryRepair } from './repair-dispatch.mjs';
import { generate } from './repair-generate.mjs';
import {
  advance,
  confirmed,
  fingerprint,
  recordApproval,
  repairWorker,
  reportedModel,
  reviewTarget,
  targets,
  vetted,
} from './repair-policy.mjs';
import { landingMethod } from './reviewed-range.mjs';

/** @import { RepairRequest, Repair, Entry } from './types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { Policy } from './repair-policy.mjs' */
/** @import { ReplayReport } from '#executor/conflict-hunks.mjs' */

/** @param {ModuleContext} ctx - Leader
 * @param {Entry} e - Active work
 * @param {Policy} policy - Current policy
 * @param {boolean} [landing] - Require completed verification */
export async function assertPolicy(ctx, e, policy, landing = false) {
  const r = e.repair;
  if (!r) {
    return;
  }
  const settings = await ctx.services.settings.getAll();
  if (!policy.conflicts || r.policy !== fingerprint(policy, settings)) {
    throw conflict('Repair policy changed. Retry integration');
  }
  if (
    landing &&
    (!r.verified ||
      r.verified.head !== e.candidate ||
      r.verified.base !== e.base ||
      r.verified.parent !== e.review ||
      (policy.requireLightweightReview && !vetted(r, e.candidate)))
  ) {
    throw conflict('Missing repair verification');
  }
}

/** @param {Repair} r - Reviewed result
 * @param {{valid:boolean,text:string}} reply - Answer of the reviewer
 * @returns {string}
 * Review guidance that names affected files when the verdict is valid.
 */
const refusal = ({ report }, { valid, text }) =>
  valid && text.startsWith('BLOCKER')
    ? `The lightweight review rejected the result in ${named(report.files)}. ${newReview}`
    : 'The lightweight review gave no verdict';

/** @param {RepairRequest} request - Active repair
 * @param {Job} job - Worker result
 * @param {Job} integration - Current replay
 * @returns {Promise<void | string[]>}
 * Accepted hunk replacements or no replacements when repair must continue.
 */
export async function response(request, job, integration) {
  const { ctx, e } = request;
  const { repair: r, target } = repairWorker(e, job);
  delete r.active;
  const raw = await ctx.services.jobs.readResult(job.id);
  const text = (raw ?? job.resultSummary ?? '').trim();
  const usage = await ctx.services.usage.totals({ jobId: job.id });
  const valid =
    job.state === 'succeeded' &&
    text.length <= 16000 &&
    usage.outputTokens <= REPAIR_MAX_OUTPUT_TOKENS;
  if (r.review === job.id) {
    const approved = valid && text === 'APPROVED';
    if (
      job.state !== 'succeeded' ||
      (approved && !reviewTarget(r, target, reportedModel(job)))
    ) {
      return otherReviewer(request, r);
    }
    if (approved) {
      recordApproval(r, job, target, integration.metadata.commit);
      return;
    }
    const rejected = valid && text.startsWith('BLOCKER');
    return retryRepair(request, refusal(r, { valid, text }), {
      rejected,
      feedback: rejected ? text : undefined,
    });
  }
  return replacements(request, job, r, { valid, usage, text, target });
}

/** @param {RepairRequest['policy']} policy - Review requirement
 * @param {Parameters<typeof confirmed>[0]} attempt - Who answered
 * @param {string[]|undefined} answers - Well-formed replacements
 * @returns {string[]|undefined} Replacements that a review can follow */
const attributable = (policy, attempt, answers) =>
  policy.requireLightweightReview && !confirmed(attempt) ? undefined : answers;

/** Older nodes report a replay without a commit as a success.
 * @param {Job} job - Executor result
 * @returns {string|null|undefined} Why there is no commit */
const replayFailure = ({ state, error, metadata }) =>
  metadata.gitError ?? (state === 'failed' ? error : undefined);

/** @param {RepairRequest} request - Active integration
 * @param {Job} job - Executor result
 * @returns {Promise<boolean>}
 * Whether the candidate can proceed under the applicable review policy.
 */
export async function inspectReplay(request, job) {
  const { ctx, e, policy } = request;
  if (e.repair?.retryReason !== undefined) {
    await retryRepair(request, e.repair.retryReason, {
      feedback: e.repair.feedback,
    });
    return true;
  }
  const m = job.metadata;
  /** @type {ReplayReport} */
  const report = m.replay;
  if (!report) {
    return inspectMissingReplay(request, job);
  }
  validateReplay(request, job);
  if (!e.repair && report.equivalent === true && !report.files.length) {
    return false;
  }
  if (!e.repair) {
    const ladder = await targets(ctx, policy, request.source);
    e.repair = {
      ...ladder,
      stage: 'verifying',
      report,
      attempts: [],
      spent: e.repairSpent,
    };
  }
  const r = e.repair;
  r.report = report;
  const pending = report.hunks.filter(h => h.resolution === undefined);
  if (pending.length) {
    await resolvePending(request, job, pending);
    return true;
  }
  if (report.generate) {
    await generate(request, job, r);
    return true;
  }
  return reviewPatch(request, r, job);
}

/** @param {RepairRequest} request - Active integration
 * @param {Job} job - Integration without a replay report
 * @returns {Promise<boolean>} Whether a repair is continuing */
async function inspectMissingReplay(request, job) {
  const { e } = request;
  const failure = replayFailure(job);
  if (e.repair) {
    await retryRepair(request, failure ?? 'Replay failed', {
      feedback: failure ?? undefined,
    });
    return true;
  }
  if (job.metadata.replayChange && failure) {
    e.repair = {
      policy: '',
      models: [],
      stage: 'parked',
      attempts: [],
      report: { files: [], intent: '', hunks: [] },
    };
    throw conflict(failure);
  }
  if (job.metadata.replayChange && job.metadata.committed) {
    throw conflict('Missing replay evidence');
  }
  return false;
}

/** @param {RepairRequest} request - Active integration
 * @param {Job} job - Replay that stopped at a conflict
 * @param {ReplayReport['hunks']} pending - Hunks an agent has to write */
async function resolvePending(request, job, pending) {
  const { policy } = request;
  const r = /** @type {Repair} */ (request.e.repair);
  const m = job.metadata;
  advance(r, m.answers);
  r.pending = pending;
  r.prefix = m.answers;
  if (!m.answers?.length) {
    r.first = pending;
  }
  const files = named(new Set(pending.map(h => h.path)));
  const reason = `Conflicts with ${m.targetBranch} in ${files}. Queue fix starts a job that resolves them.`;
  // Only checks can tell whether text that an agent writes here works.
  if (!policy.checks.length) {
    throw conflict(reason);
  }
  await retryRepair(request, reason);
}

/** @param {ModuleContext} ctx - Leader
 * @param {Entry} e - Tested candidate */
export async function verifyRepair(ctx, e) {
  const r = e.repair;
  if (!r || r.verified) {
    return;
  }
  if (
    !e.base ||
    !e.candidate ||
    e.checkedHead !== e.candidate ||
    e.checkedBase !== e.base
  ) {
    throw conflict('Repair checks missing');
  }
  const reviewReason = r.approved
    ? 'lightweight review passed'
    : 'review waived';
  r.verified = {
    base: e.base,
    head: e.candidate,
    parent: e.review,
    reason: r.report.equivalent ? 'equivalent patch' : reviewReason,
  };
  r.stage = 'verified';
  const { review, reviewIdentity, reviewModel } = r;
  await ctx.services.audit.record({
    actor: MERGE_QUEUE_ACTOR.by,
    via: MERGE_QUEUE_ACTOR.by,
    action: 'merge.approval',
    target: e.id,
    data: { ...r.verified, review, reviewIdentity, reviewModel },
  });
}

/**
 * Reject a lossy proposal before spending an integration job on it.
 * @param {string[]} answers - Replacement text in report order
 * @param {ReplayReport['hunks']} pending - Unresolved hunks alone
 * @returns {string|undefined} Feedback for the next writer
 */
function answerProblem(answers, pending) {
  for (const [index, answer] of answers.entries()) {
    try {
      checkAnswer(answer, pending[index]);
    } catch (error) {
      if (!isVespiaryError(error) || error.code !== 'E_CONFLICT') {
        throw error;
      }
      return `Hunk ${index + 1}: ${error.message}`;
    }
  }
}

/**
 * @param {boolean} valid - Successful response within budget
 * @param {string} text - Writer output
 * @param {number} count - Number of pending hunks
 * @returns {string[]|undefined} One replacement per hunk, if well formed
 */
function parseAnswers(valid, text, count) {
  try {
    if (valid) {
      return z.array(z.string()).length(count).parse(JSON.parse(text));
    }
  } catch {
    // Malformed output costs an attempt and goes back to the next writer.
  }
}

/** @param {RepairRequest} request - Queue context
 * @param {Job} job - Worker
 * @param {Repair} r - Attempt state
 * @param {{valid:boolean,target:string,usage:{inputTokens:number,outputTokens:number},text:string}} result - Bounded response
 * @returns {Promise<void | string[]>}
 * Valid replacements with any saved prefix, or the result of retrying repair.
 */
async function replacements(request, job, r, { valid, usage, text, target }) {
  const { ctx, e } = request;
  const attempt = r.attempts.at(-1);
  if (!attempt || attempt.id !== job.id || !r.pending) {
    throw conflict('Missing repair attempt');
  }
  attempt.effective = target;
  attempt.reported = reportedModel(job);
  attempt.models = /** @type {string[]|undefined} */ (
    job.metadata.reportedModels
  );
  attempt.tokens = usage.inputTokens + usage.outputTokens;
  attempt.duration =
    (job.finishedAt ?? ctx.clock.now()) - (job.startedAt ?? job.createdAt);
  let answers = parseAnswers(valid, text, r.pending.length);
  const malformed = !answers;
  answers = attributable(request.policy, attempt, answers);
  const problem = answers && answerProblem(answers, r.pending);
  if (problem) {
    answers = undefined;
  }
  attempt.status = answers ? 'proposed' : 'invalid';
  if (job.state !== 'succeeded') {
    attempt.status = 'unavailable';
  }
  await ctx.services.audit.record({
    actor: MERGE_QUEUE_ACTOR.by,
    via: MERGE_QUEUE_ACTOR.by,
    action: 'merge.repair',
    target: e.id,
    data: { ...attempt, files: r.report.files },
  });
  if (!answers) {
    if (problem) {
      return retryRepair(request, problem, { feedback: problem });
    }
    return retryRepair(request, 'Missing replacements', {
      feedback:
        attempt.status === 'invalid' && malformed
          ? 'The reply was not a JSON array with one string per hunk.'
          : undefined,
    });
  }
  r.stage = 'replaying';
  return [...(r.prefix ?? []), ...answers];
}

/** @param {RepairRequest} request - Queue context
 * @param {Job} job - Result */
function validateReplay({ policy, source, e }, job) {
  const m = job.metadata;
  if (m.gitError) {
    // A network failure while publishing the candidate can be retried.
    throw conflict(m.gitError);
  }
  if (
    !m.replayChange ||
    !policy.conflicts ||
    job.createdBy !== MERGE_QUEUE_ACTOR.by ||
    job.parentId !== e.id ||
    job.state !== 'succeeded' ||
    m.mergeSource !== source.metadata.mergeSource ||
    m.mergeHead !== e.head ||
    m.reviewedBase !== e.reviewedBase ||
    m.baseCommit !== e.base ||
    m.mergeMethod !== landingMethod(e, policy.mergeMethod) ||
    JSON.stringify(m.regenerate) !== JSON.stringify(policy.regenerate)
  ) {
    throw conflict('Invalid replay evidence');
  }
}

/** Even if a resolved conflict adds exactly the reviewed lines, nobody has seen
 * them next to those of the target.
 * @param {RepairRequest} request - Current entry
 * @param {Repair} r - Attempt
 * @param {Job} job - Replay
 * @returns {Promise<boolean>}
 * True when the repair has enough review evidence to proceed.
 */
async function reviewPatch(request, r, job) {
  const { report } = r;
  const { policy } = request;
  const m = job.metadata;
  if (policy.requireLightweightReview && !vetted(r, m.commit)) {
    if (!report.comparison || !m.commit) {
      throw conflict('Missing comparison for review');
    }
    await otherReviewer(request, r);
    return true;
  }
  r.stage = 'checking';
  return false;
}
