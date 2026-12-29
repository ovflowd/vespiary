import { z } from 'zod';

import { effort as level } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import { landPolicy } from '#config/sections/merge-queue.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { jobChecksFor } from '#git/job-checks.mjs';
import { liveReviewTarget } from '#git/review-target.mjs';
import { roleProblem } from '#providers/roles.mjs';
import { reviewBase } from '#src/review/contract.mjs';
import { reviewPrompt } from '#src/review/review-prompt.mjs';
import { triagePrompt } from '#src/review/triage.mjs';

import { MAX_PRIORITY } from '../constants.mjs';
import { hasPull } from '../job-push.mjs';
import { get as getJob } from '../job-read.mjs';
import { setValue } from '../kv.mjs';
import { latestReview } from '../merge-policy.mjs';
import { fixBase, inheritContext } from '../queue/continuation.mjs';
import { nextNode } from '../queue/job-node.mjs';
import { fallbackTarget } from '../queue/model.mjs';
import { matchesReview, partialFixReview } from './children.mjs';
import { independentReviewer, comparisonMetadata } from './convergence.mjs';
import { knownFindings } from './followup-filing.mjs';
import { fitPrompt, fixPrompt } from './prompts.mjs';
import { retireParked, save } from './state.mjs';

/** @import { Job, ServiceDeps } from '../types.d.ts' */
/** @import { Round } from './prompts.mjs' */
/** @import {Context} from './autopilot.mjs' */

/** Prefer independent configured targets without pinning an account or
 * overriding the normal lease-time availability checks.
 * @param {Context} ctx - Current work
 * @param {Round|undefined} prior - Original reviewer
 * @returns {Promise<{ provider: ReturnType<typeof providerId.parse>, model?: string | null, effort?:
 * z.infer<typeof level> | null, accountId?: string } | undefined>} A reviewer
 * independent of the prior one, if configured. */
async function reviewer({ deps, project, root, work }, prior) {
  if (!prior) {
    return;
  }
  const opinion = prior.findings?.some(item => item.rule === 'inconclusive');
  const swarm = await deps.settings.get('swarm');
  const providers = await deps.settings.get('providers');
  const accounts = await deps.accounts.list();
  const specs = new Set([
    ...swarm.fallbacks,
    ...accounts
      .filter(account => account.enabled)
      .map(account => account.provider),
    swarm.provider,
    ...Object.entries(providers).flatMap(([name, p]) =>
      p.preferredModels.map(model => `${name}:${model}`)
    ),
  ]);
  const node = await nextNode(deps, root, work);
  for (const spec of specs) {
    const target = fallbackTarget(
      { swarm, providers },
      project.providerOverrides,
      spec,
      node
    );
    const provider = providerId.parse(target.provider);
    if (accounts.some(account => account.provider === provider)) {
      const available = await deps.accounts.candidates(provider);
      if (!available.length) {
        continue;
      }
    }
    const { model, effort, problem } = target;
    if (
      !problem &&
      !(opinion && model && model === prior.model) &&
      independentReviewer(prior, { provider, model, accountId: null }) &&
      !roleProblem(provider, {
        providers,
        model,
        role: 'review',
        jobMode: 'ro',
      })
    ) {
      return { provider, model, effort: level.parse(effort) };
    }
  }
  return opinion ? undefined : anotherAccount(deps, prior);
}

/** @param {Context['deps']} deps - Services
 * @param {Round} prior - Original reviewer
 * @returns {Promise<{ provider: ReturnType<typeof providerId.parse>, model: string | null | undefined,
 * accountId: string } | undefined>} Same provider and model under another
 * account. */
async function anotherAccount(deps, prior) {
  if (prior.provider && prior.accountId) {
    const provider = providerId.parse(prior.provider);
    const candidates = await deps.accounts.candidates(provider);
    const account = candidates.find(item =>
      independentReviewer(prior, {
        provider,
        model: prior.model ?? null,
        accountId: item.id,
      })
    );
    if (account) {
      return { provider, model: prior.model, accountId: account.id };
    }
  }
}

/** @param {Context} ctx - Locked series
 * @param {'fix'|'review'|'triage'|'refresh'} kind - Next action
 * @returns {Promise<Awaited<ReturnType<typeof enqueueChild>> | undefined>} The
 * child, or undefined after marking the series stuck. */
async function queueChild(ctx, kind) {
  try {
    return await enqueueChild(ctx, kind);
  } catch (error) {
    if (
      error instanceof z.ZodError ||
      (isVespiaryError(error) &&
        ['E_INVALID', 'E_NOT_FOUND', 'E_FORBIDDEN'].includes(error.code))
    ) {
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
 * @param {'fix'|'review'|'triage'|'refresh'} kind - Next action
 * @returns {Promise<{ target: any, prompt: string } | null | undefined>} Prompt and
 * target of the child, if one is available. */
async function childSpec(ctx, kind) {
  const { deps, work, policy, project, data } = ctx;
  if (kind === 'refresh') {
    return {
      prompt:
        'Integrate the current target base into the existing work branch, resolve any conflicts, and run the project checks.',
      target: policy.fix,
    };
  }
  if (kind === 'fix') {
    const defaults = await deps.settings.get('mergeQueue');
    const { mergeQueue, land } = project.providerOverrides;
    const { checks } = landPolicy.parse({
      ...defaults,
      .../** @type {object} */ (land),
      .../** @type {object} */ (mergeQueue),
    });
    const jobs = {
      get: getJob.bind(null, deps),
      hasPull: hasPull.bind(null, deps),
    };
    const shorter = await jobChecksFor(
      { settings: deps.settings, jobs },
      project,
      { branch: work.branch, baseRef: fixBase(work) ?? null, metadata: {} }
    );
    return {
      prompt: fixPrompt(work, policy, data.history, shorter ?? checks),
      target: policy.fix,
    };
  }
  const triage = kind === 'triage';
  const prior = data.history.findLast(round => round.reviewedSha);
  /** @type {Context['policy']['reviewer'] | Awaited<ReturnType<typeof reviewer>>} */
  let target = policy.reviewer;
  if (triage || prior?.responses?.some(item => item.status === 'disputed')) {
    target = await reviewer(ctx, prior);
    if (!target) {
      return null;
    }
  }
  if (triage) {
    return {
      target,
      prompt: triagePrompt(data.history, reviewBase(work, ctx.root)),
    };
  }
  const prompt = reviewPrompt(work, policy, data.history, {
    repair: Boolean(data.contractFailures),
    root: ctx.root,
  });
  if (policy.convergence === 'strict') {
    return { target, prompt };
  }
  const known = await knownFindings(ctx);
  return { target, prompt: fitPrompt(prompt, [known]) };
}

/** @param {Context} ctx - Locked series
 * @param {'fix'|'review'|'triage'|'refresh'} kind - Next action
 * @returns {Promise<Job | null>} The queued job, or null when no target is
 * available. */
async function enqueueChild(ctx, kind) {
  const { deps, work, policy, project, data } = ctx;
  const spec = await childSpec(ctx, kind);
  if (!spec) {
    return null;
  }
  const { target, prompt } = spec;
  const fix = kind === 'fix' || kind === 'refresh';
  const reviewed = data.history.findLast(round => round.reviewedSha);
  const node = await nextNode(deps, ctx.root, work);
  const child = await deps.queue.enqueue(
    {
      project: project.id,
      parentId: work.id,
      baseRef: work.branch,
      title: childTitle(ctx, kind),
      reason: fix ? 'Address review blockers' : 'Review the current commit',
      metadata: {
        ...comparisonMetadata(ctx, kind, reviewed),
        reviewRound:
          data.history.filter(r => r.reviewedSha).length + Number(!fix),
      },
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

/** @param {Context['data']} data - Series awaiting reviewer evidence
 * @returns {'tie-break' | 'reviewing'} A disputed blocker makes the next review
 * a tie-break. */
export function reviewStage(data) {
  const tie = data.history
    .findLast(r => r.reviewedSha)
    ?.responses?.some(item => item.status === 'disputed');
  return tie ? 'tie-break' : 'reviewing';
}

/** @param {Context} ctx - Work to review
 * @returns {Promise<boolean>} Whether recorded conflicts apply to the live target */
async function stillConflicts({ work, deps, project }) {
  const { targetCommit, targetConflicts } = work.metadata;
  if (
    typeof targetCommit !== 'string' ||
    !Array.isArray(targetConflicts) ||
    !targetConflicts.length
  ) {
    return false;
  }
  const live = await liveReviewTarget(deps, project, work.baseRef);
  return live === targetCommit;
}

/** @param {Context} ctx - Current series
 * @param {boolean} [retry] - Fresh attempt
 * @returns {Promise<boolean>} False when no reviewer could be dispatched. */
export async function queueReview(ctx, retry = false) {
  const { data } = ctx;
  /** @type {Awaited<ReturnType<typeof queueChild>>} */
  let child = await latestPinnedReview(ctx.deps, ctx.work);
  if (!child) {
    const conflicted = await stillConflicts(ctx);
    if (conflicted) {
      await queueFix(ctx, true);
      return true;
    }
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

/** @param {Context} ctx - Locked series
 * @param {Job} job - Review that approved the current head */
export async function enrollApproved({ deps, work }, job) {
  await setValue(deps, {
    namespace: 'merge.reviews',
    key: `${job.finishedAt}-${job.id}`,
    value: {
      project: work.projectId,
      id: work.id,
      head: work.metadata.commit,
      review: job.id,
      autopilot: true,
    },
  });
}
