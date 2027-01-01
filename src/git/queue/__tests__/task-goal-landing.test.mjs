import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { digest } from '../policy.mjs';
import { targetOf } from './merge-repo.mjs';
import { lands, orchestrated, put } from './orchestrator-approval-lab.mjs';
import { completeQueuedJob } from './queue-fixture.mjs';

/** @import { Lab } from './queue-lab.mjs' */

/** The command on the server, which may do everything. */
const CLI = { by: 'cli', personId: null, steer: true };

/**
 * @param {Lab} repo - Fixture, whose project reviews by hand
 * @param {boolean} enabled - Whether it reviews by itself, which a goal wants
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
 * One turn of the daemon, with the project set up as a goal needs it.
 *
 * @param {Lab} repo - Fixture
 */
const turn = async repo => {
  await reviews(repo, true);
  await repo.t.services.tasks.settle();
  await repo.t.services.tasks.advanceGoals();
  await reviews(repo, false);
};

/**
 * Does the work of the job that is queued, and has it reviewed.
 *
 * @param {Lab} repo - Fixture
 * @param {string} id - The job
 * @returns {Promise<void>}
 */
const work = async (repo, id) => {
  const { t, run, work: git, commit, source } = repo;
  const start = await targetOf(t.paths.home, run);
  await git('fetch', '-q', 'origin');
  await git('switch', '-qC', 'task', start);
  await put(repo, { basics: 'basics\n' });
  const head = await commit('basics', {});
  await git('push', '-q', 'origin', `${head}:refs/heads/vespiary/${id}`);
  const finish = completeQueuedJob(t.services.queue, source, {
    markRunning: true,
  });
  await finish('Done', {
    commit: head,
    baseCommit: start,
    pushed: true,
    mergeBranch: `vespiary/${id}`,
    mergeSource: digest(source),
  });
  await repo.review({ id, head });
};

for (const driver of DRIVERS) {
  describe(`Landing the work of a goal (${driver})`, () => {
    it('starts the next task only once the one it needs has landed', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      const { tasks } = t.services;
      const goal = await tasks.addGoal(
        { project: repo.p.id, title: 'Site' },
        CLI
      );
      const basics = await tasks.add(
        { project: repo.p.id, title: 'Basics', goal: goal.id },
        CLI
      );
      await tasks.add(
        {
          project: repo.p.id,
          title: 'Home page',
          goal: goal.id,
          needs: [basics.id],
        },
        CLI
      );
      await reviews(repo, true);
      const { plan } = await tasks.goalPreview(goal.id);
      await tasks.startGoal({ id: goal.id, input: { plan } }, { by: 'cli' });
      await turn(repo);
      const first = await tasks.find(basics.id);
      const id = String(first.jobId);
      await work(repo, id);

      await turn(repo);
      const unlanded = await t.store.all(
        'SELECT title FROM jobs WHERE task_id IS NOT NULL AND kind = ? AND parent_id IS NULL',
        ['agent']
      );
      await lands(repo, id);
      await turn(repo);
      const landed = await t.store.get(
        "SELECT title, state FROM jobs WHERE title = 'Home page'"
      );
      await repo.work('fetch', '-q', 'origin');
      const onTarget = await repo.work('show', 'origin/main:basics');
      const done = await tasks.view(basics.id);

      assert.deepEqual(
        unlanded.map(row => row.title),
        ['Basics']
      );
      assert.equal(done.state, 'done');
      assert.deepEqual([landed?.title, landed?.state], ['Home page', 'queued']);
      assert.match(String(onTarget), /basics/);
    });
  });
}
