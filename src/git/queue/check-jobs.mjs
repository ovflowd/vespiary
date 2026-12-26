import { MERGE_QUEUE_ACTOR } from './constants.mjs';
import { compare } from './evidence.mjs';
import { digest } from './policy.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Entry } from './types.d.ts' */
/** @import { Policy } from './retry.mjs' */

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Entry} e - Work the checks belong to
 * @param {{ref:string|undefined,checks:string[][]}} tested - Commit and project checks
 * @returns {Promise<string>} New check job */
const enqueueCheck = async (ctx, p, e, { ref, checks }) => {
  const run = await ctx.services.queue.enqueue(
    {
      project: p.id,
      parentId: e.id,
      maxAttempts: 1,
      title: `Check ${ref}`,
      mode: 'ro',
      baseRef: ref,
      prompt: 'Run project merge checks',
      metadata: { checks },
    },
    MERGE_QUEUE_ACTOR
  );

  return run.id;
};

/** Always a new run. An old report would blame the change for a service that
 * broke since then.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Entry} e - Entry on that target
 * @param {Policy} policy - Checks */
const checkTarget = async (ctx, p, e, { checks }) => {
  const id = await enqueueCheck(ctx, p, e, { ref: e.base, checks });
  e.checks = [id, ...(e.checks ?? [])];
};

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Entry} e - Entry, with the check of its target if that ran before
 * @param {{ref:string|undefined,policy:Policy}} candidate - Commit and project checks */
export async function startChecks(ctx, p, e, { ref, policy }) {
  // A red target pauses the queue whatever the candidate does.
  if (policy.pauseOnRedBase && !e.checks?.length) {
    await checkTarget(ctx, p, e, policy);
  }
  const { checks } = policy;
  const id = await enqueueCheck(ctx, p, e, { ref, checks });
  e.checks = [...(e.checks ?? []), id];
}

/** Compare the results. Only a candidate that fails needs the target, which
 * tells whether the failure is new.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Entry} e - Entry with check jobs
 * @param {Policy} policy - Checks */
export async function judge(ctx, p, e, policy) {
  const unknown = await compare(ctx, e, policy, digest(p.source));
  if (unknown) {
    await checkTarget(ctx, p, e, policy);
  }
}
