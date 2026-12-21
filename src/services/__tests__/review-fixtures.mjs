import assert from 'node:assert/strict';

import { createProject } from '#test/services.mjs';
const head = 'a'.repeat(40);
const next = 'b'.repeat(40);
const by = { by: 'tester' };
const defect =
  '1. src/job.mjs:90 — crash\nRelease blocker: yes\nReproduction: open a job\nSuggested fix: check the value';
const note =
  '2. src/job.mjs:12 — naming\nRelease blocker: no\nReproduction: read line 12\nSuggested fix: rename';
const approved = `VERDICT: APPROVED ${head}`;
const changes = `${defect}\n${note}\nVERDICT: CHANGES REQUESTED ${head}`;
/** @import {TestServices} from '#test/types.d.ts' */
/** @param {TestServices} t - Test store
 * @param {Record<string,unknown>} [review] - Project options
 * @param {string} [branch] - Work branch
 * @param {{checkout?:{commit:string,baseCommit?:string},title?:string}} [options] - Root checkout and original work title */
async function setup(t, review = {}, branch = 'topic', options = {}) {
  const { queue, projects } = t.services;
  const project = await createProject(t.services);
  await projects.update(project.id, {
    providerOverrides: { review: { convergence: 'strict', ...review } },
  });
  const job = await queue.enqueue(
    {
      project: project.id,
      title: options.title ?? 'work',
      prompt: 'edit',
      branch,
    },
    by
  );
  await finish(t, 'done', options.checkout ?? { commit: head });
  return job;
}
/** @param {TestServices} t - Test store
 * @param {string} text - Full verdict
 * @param {Record<string,unknown>} [metadata] - Checkout evidence */
async function finish(t, text, metadata = { baseCommit: head }) {
  const { queue } = t.services;
  const job = await queue.lease({ nodeId: 'node' });
  assert.ok(job);
  return queue.complete(job.id, job.leaseToken, {
    resultSummary: text.slice(0, 20),
    resultText: text,
    metadata:
      job.kind === 'review'
        ? { reviewFiles: ['src/feature.mjs'], ...metadata }
        : metadata,
  });
}

export { setup, finish, by, head, next, approved, defect, note, changes };

/** @param {TestServices} t - Test store
 * @param {number} delay - Backoff in milliseconds */
export async function awaitRetry(t, delay) {
  const { reviews, queue } = t.services;
  t.clock.advance(delay - 1);
  await reviews.tick();
  const early = await queue.lease({ nodeId: 'node' });
  assert.equal(early, null);
  t.clock.advance(1);
  await reviews.tick();
}
