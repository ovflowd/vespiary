import { z } from 'zod';

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { jobChecksFor, passedChecksFor } from '#git/job-checks.mjs';
import { reviewBase } from '#src/review/contract.mjs';
import { reviewPrompt } from '#src/review/review-prompt.mjs';
import { triagePrompt } from '#src/review/triage.mjs';
import { fromJson } from '#store/columns.mjs';

import { MAX_PRIORITY } from '../constants.mjs';
import { hasPull } from '../job-push.mjs';
import { get as getJob } from '../job-read.mjs';
import { getValue, keys } from '../kv.mjs';
import { latestReview } from '../merge-policy.mjs';
import { fixBase, inheritContext } from '../queue/continuation.mjs';
import { nextNode } from '../queue/job-node.mjs';
import {
  refusedTargets,
  reviewRefusalTargets,
} from '../queue/refusal-targets.mjs';
import { workBases } from '../work-base.mjs';
import { matchesReview, partialFixReview } from './children.mjs';
import { attachReview } from './completion.mjs';
import { knownFindings } from './followup-filing.mjs';
import { planQuestion } from './plan-question.mjs';
import { fitPrompt, fixPrompt } from './prompts.mjs';
import { reviewChoice } from './reviewer-choice.mjs';
import { retireParked, save } from './state.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Job, ServiceDeps } from '../types.d.ts' */
/** @import { Round } from './prompts.mjs' */
/** @import {Context} from './autopilot.mjs' */

/** @param {Context['data']} data - Attempts of this work
 * @returns {Set<string|undefined>} Providers that declined this checkout */
export function declinedProviders(data) {
  return new Set(
    data.history
      .filter(item => item.workId === data.workId)
      .flatMap(item =>
        // Earlier versions recorded any report they refused, without a decline.
        item.refused && item.declined
          ? [item.provider]
          : (item.declinedTriage ?? [])
      )
  );
}

/** @param {Context['deps']} deps - Services
 * @returns {Parameters<typeof jobChecksFor>[0]} What tells the checks of a job */
const checkLookup = deps => ({
  settings: deps.settings,
  kv: { get: getValue.bind(null, deps), keys: keys.bind(null, deps) },
  jobs: {
    get: getJob.bind(null, deps),
    hasPull: hasPull.bind(null, deps),
    workBases: workBases.bind(null, deps),
  },
});

/** @param {Context} ctx - Locked series
 * @param {'fix'|'review'|'triage'|'refresh'} kind - Next action
 * @returns {Promise<Awaited<ReturnType<typeof enqueueChild>> | undefined>} The
 * child, or undefined after marking the series stuck. */
async function queueChild(ctx, kind) {
  try {
    return await enqueueChild(ctx, kind);
  } catch (error) {
    // Its job is queued by then: only undoing the whole step takes it back.
    const { project, deps } = ctx;
    const kept = await deps.projects.find(project.id, { idOnly: true });
    if (!kept) {
      throw error;
    }
    if (
      error instanceof z.ZodError ||
      (isVespiaryError(error) &&
        ['E_INVALID', 'E_NOT_FOUND', 'E_FORBIDDEN'].includes(error.code))
    ) {
      // A question waits for this triage: asking beats stopping.
      if (kind === 'triage' && ctx.data.askReason) {
        ctx.deps.log.warn({ err: error }, 'Asking without a triage');
        return null;
      }
      await save(
        ctx,
        'stuck',
        `Could not dispatch ${kind}. ${error instanceof z.ZodError ? 'Invalid project settings.' : error.message}`
      );
      return;
    }
    throw error;
  }
}

/** @param {Context} ctx - Locked work
 * @returns {Promise<{ target: any, prompt: string }>} Prompt and target of a fix */
async function fixSpec({ deps, work, policy, project, data }) {
  const defaults = await deps.settings.get('mergeQueue');
  const { checks } = resolveQueue(defaults, project.providerOverrides);
  const shorter = await jobChecksFor(checkLookup(deps), project, {
    ...work,
    baseRef: fixBase(work) ?? null,
  });
  return {
    prompt: fixPrompt(work, policy, data.history, shorter ?? checks),
    target: policy.fix,
  };
}

/** @param {Context} ctx - Locked work
 * @param {'fix'|'review'|'triage'|'refresh'} kind - Next action
 * @param {string|null} node - Child job affinity
 * @returns {Promise<{ target: any, prompt: string, excluded?: ReturnType<typeof refusedTargets> } | null | undefined>} Prompt and
 * target of the child, if one is available. */
async function childSpec(ctx, kind, node) {
  if (kind === 'refresh') {
    return {
      prompt:
        'Integrate the current target base into the existing work branch, resolve any conflicts, and run the project checks.',
      target: ctx.policy.fix,
    };
  }
  if (kind === 'fix') {
    return fixSpec(ctx);
  }
  return reviewSpec(ctx, kind === 'triage', node);
}

/** @param {Context} ctx - Locked work
 * @param {boolean} triage - Ask for an independent release ruling
 * @param {string|null} node - Child job affinity
 * @returns {Promise<{target:any,prompt:string,excluded?:ReturnType<typeof refusedTargets>}|null|undefined>}
 * Review prompt and target, null if none is available, or undefined after
 * marking the series stuck.
 */
async function reviewSpec(ctx, triage, node) {
  const { deps, project, work, policy, data, root, refused } = ctx;
  const prior = data.history.findLast(round => round.reviewedSha);
  const { refusal, files } = await repairEvidence(ctx);
  const independent = triage || reviewStage(data) === 'tie-break';
  const declined = declinedProviders(data);
  const target = await reviewChoice(ctx, node, {
    triage,
    independent,
    prior,
    refusal,
    declined,
  });
  if (target === null) {
    if (!declined.size || (triage && data.askReason)) {
      return null;
    }
    await save(
      ctx,
      'stuck',
      'Review declined. Configure another provider for a fresh review.'
    );
    return;
  }
  const excluded =
    refused && refusedTargets(refused, independent ? prior : undefined);
  if (triage) {
    return {
      target,
      excluded,
      prompt: triagePrompt(data.history, reviewBase(work, root)),
    };
  }
  let passed;
  if (policy.autoQueue) {
    passed = await passedChecksFor(checkLookup(deps), project, work);
  }
  // Only a report with findings has a place for the answer.
  let plan;
  if (policy.convergence !== 'strict') {
    plan = await planQuestion(deps, project);
  }
  const prompt = reviewPrompt(work, policy, data.history, {
    repair: Boolean(data.contractFailures),
    refusal: refusal?.reviewFailure,
    files,
    passed,
    root,
    plan,
  });
  if (policy.convergence === 'strict') {
    return { target, prompt, excluded };
  }
  const known = await knownFindings(ctx);
  return { target, prompt: fitPrompt(prompt, [known]), excluded };
}

/** @param {Context} ctx - Locked series
 * @param {'fix'|'review'|'triage'|'refresh'} kind - Next action
 * @returns {Promise<Job | null | undefined>} The queued job, or null when no target is
 * available. */
async function enqueueChild(ctx, kind) {
  const { deps, work, policy, project, data } = ctx;
  const node = await nextNode(deps, ctx.root, work);
  const spec = await childSpec(ctx, kind, node);
  if (!spec) {
    return spec;
  }
  const { target, prompt, excluded } = spec;
  const fix = kind === 'fix' || kind === 'refresh';
  const reviewed = data.history.findLast(round => round.reviewedSha);
  const child = await deps.queue.enqueue(
    {
      project: project.id,
      parentId: work.id,
      baseRef: work.branch,
      title: childTitle(ctx, kind),
      reason: fix ? 'Address review blockers' : 'Review the current commit',
      metadata: {
        ...(fix && {
          originalBase: ctx.root.metadata.baseCommit,
          lastReviewed: reviewed?.head ?? null,
        }),
        ...(ctx.refused && { refusalRetryOf: ctx.refused.id }),
        reviewRound:
          data.history.filter(r => r.reviewedSha).length + Number(!fix),
      },
      [reviewRefusalTargets]: excluded,
      prompt,
      labels: work.labels.filter(label => !project.labels.includes(label)),
      nodeAffinity: node,
      priority: fix
        ? Math.min(MAX_PRIORITY, Math.max(1, work.priority + 1))
        : work.priority,
      ...target,
      ...(fix
        ? {
            mode: 'rw',
            ...(policy.convergence === 'converge' && { maxAttempts: 1 }),
          }
        : { kind: 'review', mode: 'ro', maxAttempts: 1 }),
    },
    { by: kind === 'triage' ? 'review-triage' : 'review-autopilot' }
  );
  // The prompt may quote the previous review and its fix outcomes.
  if (reviewed) {
    await inheritContext(
      deps,
      child.id,
      new Set([reviewed.reviewId, data.workId, ctx.root.id])
    );
  }
  return child;
}

/** @param {Context} ctx - Current series
 * @param {string} id - New or adopted job */
async function attach({ deps, root }, id) {
  await deps.store.run('UPDATE jobs SET review_root=? WHERE id=?', [
    root.id,
    id,
  ]);
}

/** @param {ServiceDeps} deps - Job store
 * @param {Job} work - Work to review
 * @returns {Promise<Job | undefined>} Latest review of the work's exact commit. */
export async function latestPinnedReview(deps, work) {
  const job = await latestReview(deps, work.id);
  if (job && matchesReview(job, work)) {
    return job;
  }
}

/** Attach a newer pinned review that finished while the series was waiting.
 * @param {Context} ctx - Locked series
 * @param {Row} row - Locked root
 * @returns {Promise<boolean>} Whether a review was attached */
export async function reattach({ deps, work, data }, row) {
  if (work.state !== 'succeeded' || !(data.reviewId || data.approvalId)) {
    return false;
  }
  const latest = await latestPinnedReview(deps, work);
  if (!latest || latest.id === data.reviewId || data.triageId) {
    return false;
  }
  await attachReview(deps, row, work, latest.id);
  return true;
}

/** @param {Context['data']} data - Series awaiting reviewer evidence
 * @returns {'tie-break' | 'reviewing'} A disputed blocker makes the next review
 * a tie-break. */
export function reviewStage(data) {
  const tie = data.history
    .findLast(r => r.reviewedSha)
    ?.responses?.some(item => item.status === 'disputed');
  return tie ? 'tie-break' : 'reviewing';
}

/** @param {Context} ctx - Current series
 * @param {boolean} [retry] - Fresh attempt
 * @returns {Promise<boolean>} False when no reviewer could be dispatched. */
export async function queueReview(ctx, retry = false) {
  const { data } = ctx;
  /** @type {Awaited<ReturnType<typeof queueChild>>} */
  let child = await latestPinnedReview(ctx.deps, ctx.work);
  if (!child && ctx.targetConflicted) {
    await queueFix(ctx, true);
    return true;
  }
  if (child && partialFixReview(ctx, child)) {
    data.reason =
      'The previous review covered only part of the fix. Reviewing the complete change from the original base.';
    child = undefined;
  }
  const replaced = retry ? ['cancelled', 'failed', 'succeeded'] : ['cancelled'];
  if (child && replaced.includes(child.state)) {
    child = undefined;
  }
  if (retry && child?.state === 'parked') {
    await retireParked(ctx, child);
    child = undefined;
  }
  if (!child) {
    child = await queueChild(ctx, 'review');
  }
  if (!child) {
    return child !== null;
  }
  await attach(ctx, child.id);
  data.reviewId = child.id;
  await save(ctx, reviewStage(data));
  return true;
}

/** @param {Context} ctx - Current series
 * @param {boolean} [refresh] - Integrate a moving base
 * @returns {Promise<void>} Settles once the fix is queued or the series is
 * blocked. */
export async function queueFix(ctx, refresh = false) {
  if (
    refresh &&
    (!ctx.policy.autoFix || ctx.data.baseRefreshId === ctx.work.id)
  ) {
    const reason =
      'Merge the current target into the work branch, resolve any conflicts and request a review of the new commit.';
    ctx.data.reason = reason;
    return save(ctx, 'blocked', reason);
  }
  if (!ctx.policy.autoFix) {
    return save(ctx, 'blocked', 'Blockers require a manual fix.');
  }
  const child = await queueChild(ctx, refresh ? 'refresh' : 'fix');
  if (!child) {
    return;
  }
  await attach(ctx, child.id);
  ctx.data.workId = child.id;
  if (refresh) {
    ctx.data.baseRefreshId = child.id;
    ctx.data.reason =
      'Resolving target conflicts before reviewing the updated commit.';
  }
  delete ctx.data.retryAt;
  delete ctx.data.fixFailures;
  delete ctx.data.triageId;
  delete ctx.data.contractFailures;
  delete ctx.data.reviewId;
  await save(ctx, 'fixing');
}

/** Relations such as the round show in badges, never in titles.
 * @param {Context} ctx - Current work
 * @param {'fix'|'review'|'triage'|'refresh'} kind - Next action
 * @returns {string} Title of the work prefixed with what the child does. */
function childTitle({ root }, kind) {
  const prefix = {
    fix: 'Fix ',
    review: 'Review ',
    triage: 'Triage ',
    refresh: 'Refresh base for ',
  }[kind];
  const title =
    root.title.replace(/^(?:Fix:\s*|(?:Fix|Review) round \d+:\s*)+/u, '') ||
    root.title;
  return (
    kind === 'fix' && title.startsWith('Fix ') ? title : prefix + title
  ).slice(0, 200);
}

/** @param {Context} ctx - Locked work item
 * @returns {Promise<boolean>} False only when no triage target is available. */
export async function queueTriage(ctx) {
  const child = await queueChild(ctx, 'triage');
  if (child) {
    await attach(ctx, child.id);
    ctx.data.triageId = child.id;
    await save(
      ctx,
      'triage',
      'Review convergence triggered independent release triage.'
    );
  }
  // An unavailable target is distinct from a dispatch failure recorded as stuck.
  return child !== null;
}

/** Read the original diff without copying large file lists into loop history.
 * Older attempts lack the refusal flag, so also check the job state.
 * @param {Context} ctx - Locked work
 * @returns {Promise<{refusal?:Round,files?:unknown}>} Last refusal for this checkout */
async function repairEvidence({ data, work, deps }) {
  if (!data.contractFailures) {
    return {};
  }
  const refusal = data.history.findLast(
    round =>
      round.refused !== false &&
      round.reviewFailure &&
      round.workId === work.id &&
      round.head === work.metadata.commit
  );
  if (!refusal) {
    return {};
  }
  const job = await deps.store.get(
    "SELECT metadata FROM jobs WHERE id=? AND parent_id=? AND project_id=? AND kind='review' AND state='succeeded'",
    [refusal.reviewId, work.id, work.projectId]
  );
  return job ? { refusal, files: fromJson(job.metadata, {}).reviewFiles } : {};
}
