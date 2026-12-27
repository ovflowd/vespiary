/** @import { Job } from '../types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { approved, by, changes, finish, head, next } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

const done = { commit: head, baseCommit: head, commits: 1, pushed: true };

/** Work that was reviewed and approved, in a project whose branches are pushed.
 * @param {TestServices} t - Services
 * @returns {Promise<Job>} The first work */
async function approvedWork(t) {
  const { projects, queue, reviews } = t.services;
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.org/org/repo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { review: { convergence: 'strict' } },
  });
  const job = await queue.enqueue(
    { project: project.id, title: 'work', prompt: 'edit' },
    by
  );
  await finish(t, 'done', done);
  await reviews.tick();
  await finish(t, approved);
  await reviews.tick();
  return job;
}

for (const origin of /** @type {const} */ (['rerun', 'manual child'])) {
  for (const stale of [false, true]) {
    const next_ = stale ? 'refresh' : 'fix';
    it(`queues the ${next_} of a ${origin} on its own branch`, async () => {
      await using t = await createTestServices();
      const first = await approvedWork(t);
      const { queue, reviews, jobs } = t.services;
      const again = await (origin === 'rerun'
        ? queue.rerun(first.id, by)
        : queue.enqueue(
            {
              project: first.projectId,
              parentId: first.id,
              title: 'more',
              prompt: 'edit',
            },
            by
          ));
      await finish(t, 'done', done);
      await reviews.tick();
      if (stale) {
        const review = await queue.lease({ nodeId: 'node' });
        assert.ok(review);
        await queue.fail(review.id, review.leaseToken, {
          error: 'blocked: stale base',
          retryable: false,
        });
      } else {
        await finish(t, changes);
      }
      await reviews.tick();
      const root = await jobs.get(again.id);
      assert.equal(root.autopilot?.status, 'fixing');
      const [fix] = await queue.list({ state: 'queued' });
      assert.equal(fix.branch, `vespiary/${again.id}`);
      if (stale) {
        return;
      }
      // The next round stays on it.
      await finish(t, 'Checks: passed\nB1 fixed: opens', {
        ...done,
        commit: next,
      });
      await reviews.tick();
      await finish(t, changes.replaceAll(head, next), { baseCommit: next });
      await reviews.tick();
      const [second] = await queue.list({ state: 'queued' });
      assert.equal(second?.branch, `vespiary/${again.id}`);
    });
  }
}
