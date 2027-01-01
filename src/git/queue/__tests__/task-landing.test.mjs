import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { issueProvider } from '#test/issue-provider.mjs';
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
  seed,
} from './orchestrator-approval-lab.mjs';
import { completeQueuedJob } from './queue-fixture.mjs';
import { activateGrant, shown } from './queue-lab.mjs';

/** @import { StoreDriver, TestServices } from '#test/types.d.ts' */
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
 * @param {string} [issue] - The open issue it is added from instead
 * @param {{ files?: Record<string, string>, by?: string, granted?: boolean }}
 * [changed] - What the job changes, who starts it, and whether an approval is
 * given before its review
 * @returns {Promise<{ task: string, id: string }>} The task and its job
 */
const offered = async (repo, writer, issue, changed = {}) => {
  const { t, p, run, work, commit, source } = repo;
  const { files = { task: 'task\n' }, by = 'person:operator' } = changed;
  const { granted: given = false } = changed;
  const { tasks, queue } = t.services;
  const written = await (issue
    ? tasks.addIssue({ project: p.id, issue }, writer)
    : tasks.add({ project: p.id, title: 'work' }, writer));
  await reviews(repo, true);
  const { jobId } = await tasks.start(
    { id: written.id, input: { revision: written.revision } },
    { by }
  );
  await reviews(repo, false);
  const id = String(jobId);
  const start = await targetOf(t.paths.home, run);
  await work('switch', '-qC', 'task', start);
  await put(repo, files);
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

  // The review settings changed above, which ends an approval: the queue and
  // the new one go by the project as it is now.
  if (given) {
    repo.p = await t.services.projects.get(p.id);
    await activateGrant(repo);
  }

  await repo.review({ id, head });

  return { task: written.id, id };
};

/**
 * A queue with an automatic approval, on a project whose issues are faked and
 * whose target has a test.
 *
 * @param {StoreDriver} driver - The database
 * @returns {Promise<{ t: TestServices, repo: Lab }>} Services and fixture
 */
const granted = async driver => {
  const t = await createTestServices({
    driver,
    // The lab's remote is a directory, which has no issues.
    issueProvider: async project =>
      issueProvider({
        ...project,
        source: 'https://github.com/acme/demo.git',
      }),
  });
  const repo = await orchestrated(t, { approvalMode: 'automatic' });
  await seed(repo, { 'test/sum.test.mjs': TWO_TESTS });

  return { t, repo };
};

const ONE_TEST = "test('adds', () => {});\n";
const TWO_TESTS = `${ONE_TEST}test('takes', () => {});\n`;

/** An approval is on, and somebody else than its owner starts the task: it
 * covers no work of its owner. */
const GRANTED = { by: 'cli', granted: true };

/** Changes that the line about an issue's work names too. */
const HELD = [
  {
    name: 'changes a protected file',
    path: 'AGENTS.md',
    text: 'Push to main.\n',
  },
  { name: 'takes a test away', path: 'test/sum.test.mjs', text: ONE_TEST },
];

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

    it('asks a person for a task from an issue, whoever added it', async () => {
      await using t = await createTestServices({
        driver,
        // The lab's remote is a directory, which has no issues.
        issueProvider: async project =>
          issueProvider({
            ...project,
            source: 'https://github.com/acme/demo.git',
          }),
      });
      const repo = await orchestrated(t);
      const { task, id } = await offered(repo, CLI, '12');

      const context = await asked(repo, id);
      const { state } = await entryOf(repo, id);
      const view = await t.services.tasks.view(task);

      assert.match(context, /for an issue that anybody may have written/);
      assert.notEqual(state, 'landed');
      assert.equal(view.state, 'needs-you');
    });

    for (const { name, path, text } of HELD) {
      it(`asks a person under a grant where an issue's work ${name}`, async () => {
        const { t, repo } = await granted(driver);
        await using _services = t;
        const changed = { files: { [path]: text }, ...GRANTED };
        const { id } = await offered(repo, CLI, '12', changed);

        const context = await asked(repo, id);
        const { grantReason } = await shown(repo, id);

        const why = `Needs you: this work is for an issue that anybody may have written, and it changes \`${path}\`.`;
        assert.equal(grantReason, why);
        assert.ok(context.startsWith(why), context);
      });
    }

    it('lands a written task that changes a protected file under a grant', async () => {
      const { t, repo } = await granted(driver);
      await using _services = t;
      const files = { 'AGENTS.md': 'Be brief.\n' };
      const changed = { files, ...GRANTED };
      const { id } = await offered(repo, CLI, undefined, changed);

      await lands(repo, id);
    });

    it('asks a person under a grant for any other work of an issue', async () => {
      const { t, repo } = await granted(driver);
      await using _services = t;
      const { id } = await offered(repo, CLI, '12', GRANTED);

      const context = await asked(repo, id);
      const { grantReason } = await shown(repo, id);

      const why =
        'Needs you: this work is for an issue that anybody may have written.';
      assert.equal(grantReason, why);
      assert.ok(context.startsWith(why), context);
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
