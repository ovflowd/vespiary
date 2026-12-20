import { effort as level } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import { landPolicy } from '#config/sections/merge-queue.mjs';
import { roleProblem } from '#providers/roles.mjs';
import { reviewPrompt } from '#src/review/review-prompt.mjs';

import { MAX_PRIORITY } from '../constants.mjs';
import { latestReview } from '../merge-policy.mjs';
import { inheritContext } from '../queue/continuation.mjs';
import { fallbackTarget } from '../queue/model.mjs';
import { matchesReview } from './children.mjs';
import { fixPrompt } from './prompts.mjs';
import { save } from './state.mjs';

/** @import {Context} from './autopilot.mjs' */

/** Prefer independent configured targets without pinning an account or
 * overriding the normal lease-time availability checks.
 * @param {Context} ctx - Current work */
async function reviewer({ data, policy, deps, project, work }) {
  const prior = data.history.findLast(r => r.reviewedSha);
  if (!prior?.responses?.some(item => item.status === 'disputed')) {
    return policy.reviewer;
  }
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
  for (const spec of specs) {
    const target = fallbackTarget(
      { swarm, providers },
      project.providerOverrides,
      spec,
      work.nodeAffinity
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
      (provider !== prior.provider || (model && model !== prior.model)) &&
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
  return policy.reviewer;
}

/** @param {Context} ctx - Locked series
 * @param {boolean} fix - Whether to continue the branch */
async function queueChild(ctx, fix) {
  const { deps, work, policy, project, data } = ctx;
  let prompt;
  let target;
  if (fix) {
    const defaults = await deps.settings.get('mergeQueue');
    const { mergeQueue, land } = project.providerOverrides;
    const checks = landPolicy.parse({
      ...defaults,
      .../** @type {object} */ (land),
      .../** @type {object} */ (mergeQueue),
    }).checks;
    prompt = fixPrompt(work, policy, data.history, checks);
    target = policy.fix;
  } else {
    prompt = reviewPrompt(work, policy, data.history);
    target = await reviewer(ctx);
  }
  const child = await deps.queue.enqueue(
    {
      project: project.id,
      parentId: work.id,
      baseRef: work.branch,
      title: `${fix ? 'Fix' : 'Review'} ${work.title}`.slice(0, 200),
      prompt,
      labels: work.labels.filter(label => !project.labels.includes(label)),
      nodeAffinity: work.metadata.pushed ? work.nodeAffinity : work.leaseNode,
      priority: fix
        ? Math.min(MAX_PRIORITY, Math.max(1, work.priority + 1))
        : work.priority,
      ...target,
      ...(fix
        ? { mode: 'rw' }
        : { kind: 'review', mode: 'ro', maxAttempts: 1 }),
    },
    { by: 'review-autopilot' }
  );
  // The prompt may quote the previous review and its fix outcomes.
  const source = data.history.findLast(round => round.reviewedSha);
  if (source) {
    await inheritContext(
      deps,
      child.id,
      new Set([source.reviewId, data.workId])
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

/** @param {import('../types.d.ts').ServiceDeps} deps - Job store
 * @param {import('../types.d.ts').Job} work - Work to review */
export async function latestPinnedReview(deps, work) {
  const job = await latestReview(deps, work.id);
  if (job && matchesReview(job, work)) {
    return job;
  }
}

/** @param {Context} ctx - Current series
 * @param {boolean} [retry] - Fresh attempt */
export async function review(ctx, retry = false) {
  const { data } = ctx;
  let child = await latestPinnedReview(ctx.deps, ctx.work);
  const tie = data.history
    .findLast(r => r.reviewedSha)
    ?.responses?.some(item => item.status === 'disputed');
  if (
    child?.state === 'cancelled' ||
    (child && retry && ['failed', 'succeeded'].includes(child.state))
  ) {
    child = undefined;
  }
  if (!child) {
    child = await queueChild(ctx, false);
  }
  await attach(ctx, child.id);
  data.reviewId = child.id;
  await save(
    ctx,
    tie ? 'tie-break' : 'reviewing',
    retry ? 'Review failed. Retrying once.' : undefined
  );
}

/** @param {Context} ctx - Current series */
export async function queueFix(ctx) {
  if (!ctx.policy.autoFix) {
    return save(ctx, 'blocked', 'Blockers require a manual fix.');
  }
  const child = await queueChild(ctx, true);
  await attach(ctx, child.id);
  ctx.data.workId = child.id;
  delete ctx.data.reviewId;
  await save(ctx, 'fixing');
}
