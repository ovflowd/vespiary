import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { digest } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import { targetOf } from './merge-repo.mjs';
import {
  asked,
  BEA,
  entryOf,
  lands,
  orchestrated,
  person,
  put,
} from './orchestrator-approval-lab.mjs';
import { completeQueuedJob } from './queue-fixture.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

/** The command on the server, which may do everything. */
const CLI = { by: 'cli', personId: null, steer: true };

/**
 * @param {Lab} repo - Fixture, whose project reviews by hand
 * @param {boolean} enabled - Whether it reviews by itself, which Start wants
 */
const reviews = async ({ t, p }, enabled) => {
  const { providerOverrides } = await t.services.projects.get(p.id);
  await t.services.projects.update(p.id, {
    providerOverrides: {
      ...providerOverrides,
      review: { enabled, autoQueue: enabled },
    },
  });
};

/**
 * Starts a task as the owner does, and runs its job and a review to the queue.
 * The target moves on meanwhile, so the queue has to replay the work.
 *
 * @param {Lab} repo - Fixture
 * @param {typeof CLI | { by: string, personId: string, steer: boolean }} writer
 * - Who wrote the task
 * @returns {Promise<{ task: string, id: string }>} The task and its job
 */
const offered = async (repo, writer) => {
  const { t, p, run, work, commit, source } = repo;
  const { tasks, queue } = t.services;
  const written = await tasks.add({ project: p.id, title: 'work' }, writer);
  await reviews(repo, true);
  const { jobId } = await tasks.start(
    { id: written.id, input: { revision: written.revision } },
    { by: 'person:operator' }
  );
  await reviews(repo, false);
  const id = String(jobId);
  const start = await targetOf(t.paths.home, run);
  await work('switch', '-qC', 'task', start);
  await put(repo, { task: 'task\n' });
  const head = await commit('task', {});
  await work('push', '-q', 'origin', `${head}:refs/heads/vespiary/${id}`);
  const finish = completeQueuedJob(queue, source, { markRunning: true });
  await finish('Done', {
    commit: head,
    baseCommit: start,
    pushed: true,
    mergeBranch: `vespiary/${id}`,
    mergeSource: digest(source),
  });
  await work('switch', '-qC', 'other', start);
  await commit('other', { other: 'other\n' });
  await work('push', '-qf', 'origin', 'other:main');
  await repo.review({ id, head });

  return { task: written.id, id };
};

/**
 * Runs leader passes, without their workers, until the queue has a job waiting.
 *
 * @param {Lab} repo - Fixture
 */
const queueJobWaits = async ({ t, ctx, p }) => {
  for (let pass = 0; pass < 10; pass += 1) {
    await processProject(ctx, p);
    const waiting = await t.store.get(
      "SELECT id FROM jobs WHERE created_by = 'merge-queue' AND state = 'queued'"
    );

    if (waiting) {
      return;
    }
  }
  assert.fail('the queue queued no job of its own');
};

for (const driver of DRIVERS) {
  describe(`Landing the work of a task (${driver})`, () => {
    it('is done once the queue replayed and landed it', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      const { task, id } = await offered(repo, CLI);

      await queueJobWaits(repo);
      const landing = await t.services.tasks.view(task);
      await lands(repo, id);
      const view = await t.services.tasks.view(task);
      const settled = await t.services.tasks.settle();

      assert.equal(landing.state, 'landing');
      assert.deepEqual([view.state, view.reason], ['done', null]);
      assert.equal(settled, 1);
    });

    it('asks a person where who wrote it may not approve landings', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      await person(repo, 'bea', ['member']);
      const writer = { by: BEA, personId: 'bea', steer: false };
      const { task, id } = await offered(repo, writer);

      const context = await asked(repo, id);
      const { state } = await entryOf(repo, id);
      const view = await t.services.tasks.view(task);

      assert.match(context, /Bea asked for it and may not approve landings/);
      assert.notEqual(state, 'landed');
      assert.equal(view.state, 'needs-you');
    });
  });
}
