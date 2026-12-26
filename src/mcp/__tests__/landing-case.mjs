import assert from 'node:assert/strict';

import { landingDecision } from '#git/queue/landing-decision.mjs';
import { readLane, saveLane } from '#git/queue/state.mjs';

/** @import { Job, Project } from '../../services/models.d.ts' */
/** @import { Entry } from '#git/queue/merge.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * Stores a tested merge candidate with its first human decision pending.
 * @param {ModuleContext} ctx - The test instance
 * @param {string} name - Name of the new project
 * @returns {Promise<{ entry: Entry; job: Job; project: Project; sha: string; decisionRef: string; }>}
 */
export const landingCase = async (ctx, name) => {
  const { services } = ctx;
  const project = await services.projects.create({
    name,
    sourceKind: 'git',
    source: 'https://example.test/owner/landing.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });
  const job = await services.queue.enqueue(
    { project: project.id, title: 'Tested work', prompt: 'Implement it.' },
    { by: 'author' }
  );
  const old = await readLane(ctx, project);
  const sha = 'b'.repeat(40);
  const base = 'c'.repeat(40);
  /** @type {Entry} */
  const entry = {
    id: job.id,
    head: 'a'.repeat(40),
    candidate: sha,
    base,
    checkedHead: sha,
    checkedBase: base,
    reviewedAt: ctx.clock.now(),
    review: 'review',
    priority: 0,
    depends: [],
    state: 'needs decision',
    requester: 'author',
    author: 'author',
  };
  const lane = { ...old, entries: [entry] };
  await landingDecision(ctx, lane, entry);
  await saveLane(ctx, old, lane);
  assert.ok(entry.decisionRef);

  return { entry, job, project, sha, decisionRef: entry.decisionRef };
};
