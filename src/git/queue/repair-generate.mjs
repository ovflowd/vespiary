import { conflict } from '#core/errors.mjs';

import { enqueueUnplanned } from './candidate-jobs.mjs';
import { generatedConflict } from './candidate-placement.mjs';
import { trainKey } from './lease.mjs';
import { landingMethod } from './reviewed-range.mjs';

/** @import { RepairRequest, Repair } from './types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */

/** @param {RepairRequest} request - Current entry
 * @param {Job} job - Provisional commit
 * @param {Repair} r - Attempt */
export async function generate({ ctx, policy, source, e }, job, r) {
  const { report } = r;
  const m = job.metadata;
  if (!m.pushed || !m.commit || m.generateFrom) {
    throw conflict('Missing generator input');
  }
  const checks = policy.regenerate
    .filter(rule => rule.paths.some(p => report.files.includes(p)))
    .map(rule => rule.command);
  if (!checks.length) {
    throw conflict('Missing generator rules');
  }
  // What a generator writes is not known beforehand, so no other node gets
  // the project's signature for it.
  const conflicted = generatedConflict(m, report.files, policy.regenerate);
  const regenerate = {
    project: source.projectId,
    parentId: e.id,
    mode: /** @type {const} */ ('rw'),
    baseRef: m.commit,
    maxAttempts: 1,
    title: `Regenerate ${e.id}`,
    prompt: 'Regenerate conflicted outputs',
    metadata: {
      deterministic: true,
      requireSignature: policy.requireSignature,
      replayChange: true,
      mergeHead: e.head,
      reviewedBase: e.reviewedBase,
      mergeMethod: landingMethod(e, policy.mergeMethod),
      generateFrom: e.base,
      targetBranch: m.targetBranch,
      regenerate: policy.regenerate,
      prior: report,
      checks,
    },
  };
  const next = await enqueueUnplanned(ctx, policy, regenerate, conflicted);
  await ctx.services.kv.set(
    'merge.train',
    trainKey(source.metadata.mergeSource, m.targetBranch, e.id),
    next.id
  );
  e.integration = next.id;
  r.stage = 'regenerating';
}
