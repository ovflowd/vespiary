import { tellUnreadableSteps } from '#services/check-steps.mjs';

import { advertisedQueueBranch } from '../review-target.mjs';
import { askToLeaveOut } from './ask-left-out.mjs';
import { closeInactiveCheckIncidents } from './check-incidents.mjs';
import { defaultBranchKey, laneBases, laneKey, policyFor } from './policy.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/** One project must not hold up the others.
 * @param {ModuleContext} ctx - Leader
 * @param {(ctx:ModuleContext,p:Project,base:string,heads:Map<string,Map<string,string>>)=>Promise<void>} work - Step for each target, with what the lanes of its project share in this pass
 * @param {AbortSignal} [signal] - Ends the pass before its next branch
 * @param {boolean} [refreshDefaults] - Probe ambiguous defaults before adoption */
export async function eachQueue(ctx, work, signal, refreshDefaults = false) {
  const projects = await ctx.services.projects.list();
  /** @type {Map<string,Map<string,string>|undefined>} */
  const active = new Map();
  for (const p of projects) {
    if (p.sourceKind !== 'git' || !p.pushBranches) {
      active.set(p.id, new Map());
      await endQuestions(ctx, p);
      continue;
    }
    active.set(p.id, undefined);
    try {
      await tellUnreadableSteps(ctx.services, p);
      let policy = await policyFor(ctx, p);
      if (refreshDefaults && policy.enabled && !policy.baseBranches.length) {
        const changed = await refreshDefault(ctx, p);
        if (changed) {
          policy = await policyFor(ctx, p);
        }
      }
      const bases = await basesOf(ctx, p, policy);
      active.set(p.id, new Map(bases.map(base => [base, laneKey(p, base)])));
      const heads = new Map();
      for (const base of bases) {
        if (signal?.aborted) {
          return;
        }
        await work(ctx, p, base, heads);
      }
    } catch (error) {
      ctx.log.warn({ err: error }, 'Merge queue tick failed');
    }
  }
  await closeInactiveCheckIncidents(ctx, active, signal);
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Of its queue
 * @returns {Promise<string[]>} Its branches with a queue */
async function basesOf(ctx, p, policy) {
  if (policy.enabled) {
    return laneBases(policy);
  }
  await endQuestions(ctx, p);
  return [];
}

/** No queue pass follows, so a question about the checks of a project without a
 * queue ends here.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project */
async function endQuestions(ctx, p) {
  try {
    await askToLeaveOut(ctx, p);
  } catch (error) {
    ctx.log.warn({ err: error }, 'Could not end the question about checks');
  }
}

/** Share the host's default-branch observation with queue settings readers.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @returns {Promise<boolean|undefined>} Whether the observation changed */
async function refreshDefault({ services, paths, clock }, p) {
  const { defaultBranch } = p;
  if (!defaultBranch?.startsWith('origin/')) {
    return;
  }
  const { git, settings, secrets, kv } = services;
  const branch = await advertisedQueueBranch(
    { paths, clock, git, settings, secretsService: secrets },
    p,
    defaultBranch
  );
  if (branch === undefined) {
    return;
  }
  const key = defaultBranchKey(p);
  const prior = await kv.get('merge.default-branch', key);
  if (prior !== branch) {
    await kv.set('merge.default-branch', key, branch);
    return true;
  }
}
