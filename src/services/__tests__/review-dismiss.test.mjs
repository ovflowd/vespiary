/** @import { Job } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { currentApproval } from '#git/queue/state.mjs';
import { approved, by, changes, finish, setup } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import { RunResult } from '#store/types.d.ts' */

/** A loop whose first review asked for changes, before anything follows.
 * @param {TestServices} t - Services
 * @returns {Promise<Job>}
 */
async function reviewedOnce(t) {
  const root = await setup(t);
  await t.services.reviews.tick();
  await finish(t, changes);
  return root;
}

/** @param {TestServices} t - Services
 * @param {string} id - Root of a loop
 * @param {number|null} cutoff - Since when manual reviews count
 * @returns {Promise<RunResult>}
 */
const stuck = (t, id, cutoff) =>
  t.store.run(
    "UPDATE jobs SET review_status='stuck', review_cutoff_at=?, updated_at=? WHERE id=?",
    [cutoff, t.clock.now(), id]
  );

for (const driver of DRIVERS) {
  for (const [how, recorded] of /** @type {const} */ ([
    ['recorded', true],
    ['from an older release', false],
  ])) {
    it(`keeps an approval given by hand when a stuck loop ${how} is dismissed (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { queue, reviews, jobs, projects } = t.services;
      const root = await reviewedOnce(t);
      await stuck(t, root.id, recorded ? t.clock.now() : null);
      t.clock.advance(1000);
      await queue.enqueue(
        {
          project: root.projectId,
          kind: 'review',
          title: 'look again',
          prompt: 'review',
          parentId: root.id,
          mode: 'ro',
        },
        by
      );
      const review = await finish(t, approved);
      t.clock.advance(1000);
      await reviews.control(root.id, 'dismiss');
      const project = await projects.get(root.projectId, { idOnly: true });
      const work = await jobs.get(root.id);
      const ctx = /** @type {any} */ ({ services: t.services });
      const accepted = await currentApproval(ctx, project, work);
      assert.equal(accepted.id, review.id);
    });
  }

  for (const state of ['queued', 'parked', 'leased']) {
    it(`retires a ${state} fix only while nobody runs it (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { queue, reviews, jobs } = t.services;
      const root = await reviewedOnce(t);
      await reviews.tick();
      const [fix] = await queue.list();
      if (state === 'leased') {
        await queue.lease({ nodeId: 'node' });
      } else {
        await t.store.run('UPDATE jobs SET state=? WHERE id=?', [
          state,
          fix.id,
        ]);
      }
      await stuck(t, root.id, t.clock.now());
      await reviews.control(root.id, 'dismiss');
      const after = await jobs.get(fix.id);
      assert.equal(after.state, state === 'leased' ? 'leased' : 'cancelled');
    });
  }
}
