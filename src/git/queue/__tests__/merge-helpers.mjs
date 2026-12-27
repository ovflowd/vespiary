/** @import { Project, Job } from '#services/models.d.ts' */
/** @import { QueueEvidence } from './types.d.ts' */

import { control } from '../control.mjs';
import { completeQueuedJob, createQueueProject } from './queue-fixture.mjs';
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/** @param {TestServices} t - Queue with a manual clock
 * @param {boolean} [autopilot] - Let the series handle enrollment
 * @param {boolean} [stop] - Stop before work completes
 * @param {boolean} [pushed] - Publish the work on completion
 * @returns {Promise<{ ctx: ModuleContext; p: Project; work: Job; head: string; input: { project: string; title: string; prompt: string; }; actor: { by: string; }; manual: () => Promise<Job>; finish: (resultSummary: string, metadata: QueueEvidence) => Promise<Job>; }>}
 */
export const enrollment = async (
  t,
  autopilot = true,
  stop = false,
  pushed = true
) => {
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({ ...t, isLeader: () => true, log: console })
  );
  const { queue } = t.services;
  const source = `file://${t.paths.home}/missing.git`;
  const p = await createQueueProject(t.services, source, {
    ...(autopilot
      ? { mergeQueue: { enabled: true } }
      : { land: { enabled: true } }),
    review: { enabled: autopilot, convergence: 'strict' },
  });
  const input = { project: p.id, title: 'work', prompt: 'edit' };
  const actor = { by: 'test' };
  const head = 'a'.repeat(40);
  const finish = completeQueuedJob(queue, source);
  await control(ctx, { action: 'pause', id: p.id }, 'owner', true);
  const work = await queue.enqueue(input, actor);
  if (stop) {
    await t.services.reviews.stop(work.id);
  }
  await finish('Done', {
    commit: head,
    mergeBranch: `vespiary/${work.id}`,
    pushed,
    pullRequest: { number: 1, state: 'open' },
  });
  const manual = () =>
    queue.enqueue({ ...input, kind: 'review', parentId: work.id }, actor);

  return { ctx, p, work, head, input, actor, manual, finish };
};
