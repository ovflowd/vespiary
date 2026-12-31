import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { askedBy } from '#git/contributors.mjs';
import { readLane } from '#git/queue/state.mjs';
import { issueProvider } from '#test/issue-provider.mjs';
import { finish, head } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { OPEN_TASKS_MAX } from '../tasks/write.mjs';

/** @import { StoreDriver, TestServices } from '#test/types.d.ts' */
/** @import { Project } from '../types.d.ts' */
/** @import { TaskView, TaskWriter } from '../tasks/types.d.ts' */

/** The command on the server, which may do everything. */
const cli = { by: 'cli', personId: null, steer: true };
const actor = { by: 'cli' };

/**
 * @param {StoreDriver} driver - The database
 * @returns {Promise<TestServices>} Services whose Git host answers by itself
 */
const open = driver =>
  createTestServices({
    driver,
    issueProvider: async project => issueProvider(project),
  });

/**
 * @param {TestServices} t - The services
 * @param {string} name - The project and its repository
 * @param {Record<string, Record<string, unknown>>} [overrides] - Its own settings
 * @returns {Promise<Project>} A project whose finished work can land
 */
const repository = (t, name, overrides = { mergeQueue: { enabled: true } }) =>
  t.services.projects.create({
    name,
    sourceKind: 'git',
    source: `https://github.com/acme/${name}.git`,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: overrides,
  });

/**
 * @param {TestServices} t - The services
 * @param {Project} project - Where
 * @param {string} title - The task
 * @param {TaskWriter} [writer] - Who writes it
 * @returns {Promise<TaskView>} It, as listed
 */
const add = async (t, project, title, writer = cli) => {
  const { tasks } = t.services;
  const { id } = await tasks.add({ project: project.id, title }, writer);

  return tasks.view(id);
};

/**
 * @param {TestServices} t - The services
 * @param {TaskView} task - A task
 * @param {{ by: string, tokenId?: string }} [starter] - Who starts it
 * @returns {Promise<string>} The job it queued
 */
const start = async (t, task, starter = actor) => {
  const { jobId } = await t.services.tasks.start(
    { id: task.id, input: { revision: task.revision } },
    starter
  );

  return String(jobId);
};

/**
 * @param {TestServices} t - The services
 * @param {string} id - A task
 * @returns {Promise<[string, string | null]>} Its state and why
 */
const standing = async (t, id) => {
  const { state, reason } = await t.services.tasks.view(id);

  return [state, reason];
};

/**
 * @param {TestServices} t - The services
 * @param {string} id - A job
 * @param {Record<string, any>} columns - What to write
 */
const set = async (t, id, columns) => {
  const names = Object.keys(columns).map(name => `${name} = ?`);
  await t.store.run(`UPDATE jobs SET ${names.join(', ')} WHERE id = ?`, [
    ...Object.values(columns),
    id,
  ]);
};

/**
 * @param {TestServices} t - The services
 * @param {Project} project - The project
 * @param {string} id - A job
 * @param {string} state - Where its merge queue has it
 */
const enroll = async (t, project, id, state) => {
  const lane = await readLane(t, project);
  const entries = [{ id, series: id, state }];
  await t.services.kv.set('merge.queue', lane.key, { ...lane, entries });
};

/**
 * @param {TestServices} t - The services
 * @param {string} id - A job
 * @returns {Promise<unknown>} The task it belongs to
 */
const taskOf = async (t, id) => {
  const row = await t.store.get('SELECT task_id FROM jobs WHERE id = ?', [id]);

  return row?.task_id;
};

for (const driver of DRIVERS) {
  describe(`stored tasks (${driver})`, () => {
    it('keeps them in order, and moves them', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const { tasks } = t.services;
      const first = await add(t, project, 'first');
      await add(t, project, 'second');
      const third = await add(t, project, 'third');

      /** @returns {Promise<string[]>} The titles as listed */
      const titles = async () => {
        const page = await tasks.list({ scope: null });

        return page.tasks.map(task => task.title);
      };

      await tasks.move(third.id, { to: 'top' });
      const top = await titles();
      await tasks.move(third.id, { to: 'down' });
      const down = await titles();
      await tasks.move(first.id, { to: 'up' });
      const up = await titles();

      assert.deepEqual(top, ['third', 'first', 'second']);
      assert.deepEqual(down, ['first', 'third', 'second']);
      assert.deepEqual(up, ['first', 'third', 'second']);
      const page = await tasks.list({ scope: null });
      assert.deepEqual(
        page.tasks.map(task => [task.first, task.last, task.state]),
        [
          [true, false, 'todo'],
          [false, false, 'todo'],
          [false, true, 'todo'],
        ]
      );
    });

    it('puts a task that is opened again at the end of the list', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const { tasks } = t.services;
      const first = await add(t, project, 'first');
      await add(t, project, 'second');
      const third = await add(t, project, 'third');
      /**
       * @param {number} revision - The revision seen
       * @param {'open' | 'dropped'} stage - Where the first task goes
       */
      const send = async (revision, stage) => {
        await tasks.update({ id: first.id, input: { revision, stage } }, cli);
      };
      await send(1, 'dropped');
      // Moving gives the place of the closed task to another one.
      await tasks.move(third.id, { to: 'top' });
      await send(2, 'open');

      const page = await tasks.list({ scope: null });

      assert.deepEqual(
        page.tasks.map(task => [task.title, task.first, task.last]),
        [
          ['third', true, false],
          ['second', false, false],
          ['first', false, true],
        ]
      );
    });

    it('pages, searches and keeps to the readable projects', async () => {
      await using t = await open(driver);
      const demo = await repository(t, 'demo');
      const other = await repository(t, 'other');
      const { tasks } = t.services;
      const gone = await add(t, demo, 'Fix the Header');
      await add(t, demo, 'Write docs');
      await add(t, other, 'Elsewhere');
      await tasks.update(
        { id: gone.id, input: { revision: 1, stage: 'dropped' } },
        cli
      );

      const all = await tasks.list({ scope: null, limit: 2 });
      const scoped = await tasks.list({ scope: [other.id] });
      const nothing = await tasks.list({ scope: [] });
      const found = await tasks.list({ scope: null, q: 'header' });

      assert.deepEqual([all.total, all.open, all.tasks.length], [3, 2, 2]);
      assert.deepEqual(
        scoped.tasks.map(task => task.title),
        ['Elsewhere']
      );
      assert.equal(nothing.total, 0);
      assert.deepEqual(
        found.tasks.map(task => [task.state, task.doneBy]),
        [['left-out', null]]
      );
    });

    it('takes each issue once, from the project only', async () => {
      await using t = await open(driver);
      const demo = await repository(t, 'demo');
      const { tasks } = t.services;
      const task = await tasks.add(
        { project: demo.id, title: 'one', issue: '#12' },
        cli
      );

      assert.equal(task.issue?.key, '12');
      await assert.rejects(
        tasks.add({ project: demo.id, title: 'two', issue: '#12' }, cli),
        { code: 'E_CONFLICT' }
      );
      await assert.rejects(
        tasks.add(
          {
            project: demo.id,
            title: 'three',
            issue: 'https://github.com/acme/other/issues/3',
          },
          cli
        )
      );
      const unlinked = await tasks.update(
        { id: task.id, input: { revision: 1, issue: null } },
        cli
      );
      assert.equal(unlinked.issue, null);
    });

    it('stops at the most open tasks a project can have', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      for (let index = 0; index < OPEN_TASKS_MAX; index += 1) {
        await t.store.run(
          `INSERT INTO tasks (id, project_id, title, rank, writers, created_by, created_at, updated_at)
           VALUES (?, ?, 'x', ?, '[]', 'cli', 1, 1)`,
          [`tk_${index}`, project.id, index + 1]
        );
      }

      await assert.rejects(add(t, project, 'one more'), { code: 'E_CONFLICT' });
      await t.store.run("UPDATE tasks SET stage = 'done' WHERE id = 'tk_0'");
      await add(t, project, 'in its place');
      await assert.rejects(
        t.services.tasks.update(
          { id: 'tk_0', input: { revision: 1, stage: 'open' } },
          cli
        ),
        { code: 'E_CONFLICT' }
      );
    });

    it('lets others change only their own unstarted tasks', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const { tasks, people } = t.services;
      const sam = await people.create({ name: 'Sam', roles: ['member'] });
      const writer = { by: `person:${sam.id}`, personId: sam.id, steer: false };
      const own = await add(t, project, 'own', writer);
      const theirs = await add(t, project, 'theirs');
      /**
       * @param {string} id - A task
       * @param {Record<string, unknown>} patch - What changes
       * @returns {Promise<unknown>} The change
       */
      const change = async (id, patch) => {
        const { revision } = await tasks.find(id);

        return tasks.update({ id, input: { revision, ...patch } }, writer);
      };

      await change(own.id, { title: 'renamed' });
      await assert.rejects(change(theirs.id, { title: 'x' }), {
        code: 'E_FORBIDDEN',
      });
      await assert.rejects(change(own.id, { stage: 'done' }), {
        code: 'E_FORBIDDEN',
      });
      await assert.rejects(change(own.id, { person: sam.id }), {
        code: 'E_FORBIDDEN',
      });
      await tasks.update(
        { id: theirs.id, input: { revision: 1, person: sam.id } },
        cli
      );
      await change(theirs.id, { stage: 'done' });
      const done = await tasks.view(theirs.id);
      assert.deepEqual([done.state, done.doneBy], ['done', writer.by]);
    });

    it('refuses a change made from an older copy', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const task = await add(t, project, 'first');
      const input = { revision: task.revision, title: 'second' };
      await t.services.tasks.update({ id: task.id, input }, cli);

      await assert.rejects(
        t.services.tasks.update({ id: task.id, input }, cli),
        {
          code: 'E_CONFLICT',
        }
      );
      await assert.rejects(start(t, task), { code: 'E_CONFLICT' });
    });

    it('queues one job for two starts at once', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const task = await add(t, project, 'once');

      const results = await Promise.allSettled([
        start(t, task),
        start(t, task),
      ]);
      const jobs = await t.store.all('SELECT id, task_id, mode FROM jobs');

      assert.deepEqual(results.map(result => result.status).toSorted(), [
        'fulfilled',
        'rejected',
      ]);
      assert.deepEqual(
        jobs.map(job => [job.task_id, job.mode]),
        [[task.id, 'rw']]
      );
      const started = await t.services.tasks.view(task.id);
      assert.deepEqual(
        [started.state, started.startable, started.jobId],
        ['queued', false, jobs[0]?.id]
      );
    });

    it('refuses a start where nothing would land the work', async () => {
      await using t = await open(driver);
      const bare = await repository(t, 'bare', {});
      const off = await repository(t, 'off', {
        mergeQueue: { enabled: true },
        review: { enabled: false },
      });
      const folder = await t.services.projects.create({
        name: 'folder',
        sourceKind: 'path',
        source: t.paths.home,
      });

      for (const project of [bare, off, folder]) {
        const task = await add(t, project, 'never');
        await assert.rejects(start(t, task), { code: 'E_CONFLICT' });
      }
      const jobs = await t.store.all('SELECT id FROM jobs');
      assert.equal(jobs.length, 0);
    });

    it('starts where the jobs open pull requests', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo', {
        gitPolicy: { delivery: 'pull-request' },
      });
      const task = await add(t, project, 'pull');

      const jobId = await start(t, task);

      assert.ok(jobId);
    });

    it('starts no task a person does, or one that is closed', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const { tasks, people } = t.services;
      const sam = await people.create({ name: 'Sam', roles: ['member'] });
      const held = await tasks.add(
        { project: project.id, title: 'held', person: sam.id },
        cli
      );
      const closed = await add(t, project, 'closed');
      const done = await tasks.update(
        { id: closed.id, input: { revision: 1, stage: 'done' } },
        cli
      );

      for (const task of [held, done]) {
        const view = await tasks.view(task.id);
        assert.equal(view.startable, false);
        await assert.rejects(start(t, view), { code: 'E_CONFLICT' });
      }
    });

    it('says how far a task is from its job', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const task = await add(t, project, 'work');
      const id = await start(t, task);
      /** @type {[Record<string, any>, string | null, string, string | null][]} */
      const cases = [
        [{ state: 'running' }, null, 'running', null],
        [{ state: 'failed' }, null, 'needs-you', 'Its job failed.'],
        [{ state: 'cancelled' }, null, 'needs-you', 'Its job was cancelled.'],
        [
          { state: 'succeeded', review_status: 'reviewing' },
          null,
          'review',
          null,
        ],
        [
          { state: 'succeeded', review_status: 'needs owner' },
          null,
          'needs-you',
          'Its review waits for a decision.',
        ],
        [
          { state: 'succeeded', review_status: 'approved' },
          'waiting',
          'landing',
          null,
        ],
        [
          { state: 'succeeded', review_status: 'approved' },
          'needs decision',
          'needs-you',
          'Its landing waits for a decision.',
        ],
        [
          { state: 'succeeded', review_status: null },
          null,
          'needs-you',
          'Its work changed nothing.',
        ],
        [
          { state: 'succeeded', metadata: JSON.stringify({ commit: head }) },
          null,
          'needs-you',
          'Nothing has landed it yet.',
        ],
        [{ state: 'succeeded' }, 'landed', 'done', null],
      ];

      for (const [columns, entry, state, reason] of cases) {
        await set(t, id, { review_status: null, ...columns });
        await enroll(t, project, id, entry ?? 'retired');
        const seen = await standing(t, task.id);
        assert.deepEqual(seen, [state, reason], JSON.stringify(columns));
      }
    });

    it('keeps work done once it landed, also after its job is deleted', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const landed = await add(t, project, 'landed');
      const lost = await add(t, project, 'lost');
      const id = await start(t, landed);
      const gone = await start(t, lost);
      await set(t, id, { state: 'succeeded' });
      await enroll(t, project, id, 'landed');

      const settled = await t.services.tasks.settle();
      await t.store.run('DELETE FROM jobs WHERE id IN (?, ?)', [id, gone]);

      assert.equal(settled, 1);
      const done = await t.services.tasks.view(landed.id);
      assert.deepEqual([done.stage, done.doneBy], ['done', 'vespiary']);
      const deleted = await standing(t, lost.id);
      assert.deepEqual(deleted, ['needs-you', 'Its job was deleted.']);
      const again = await t.services.tasks.view(lost.id);
      assert.equal(again.startable, true);
    });

    it('carries the task to reviews, reruns and sub-jobs, not to follow-ups', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const task = await add(t, project, 'work');
      const id = await start(t, task);
      // With the review loop off, more work can continue the branch by hand.
      await t.services.projects.update(project.id, {
        providerOverrides: {
          mergeQueue: { enabled: true },
          review: { enabled: false },
        },
      });
      await t.services.nodes.register({
        id: 'node',
        name: 'runner',
        role: 'standalone',
        version: '1',
        platform: 'linux',
      });
      await finish(t, 'done', { commit: head });
      const { queue } = t.services;
      /**
       * @param {Record<string, unknown>} input - How it relates to the job
       * @returns {Promise<string>} The new job
       */
      const queued = async input => {
        const job = await queue.enqueue(
          { project: project.id, title: 'more', prompt: 'p', ...input },
          actor
        );

        return job.id;
      };

      const rerun = await queue.rerun(id, actor);
      const child = await queued({ parent: id });
      const followUp = await queued({ followUpOf: id });
      // What Vespiary queues to clean up after a review continues the branch.
      const cleanUp = await queued({
        parentId: id,
        metadata: { followups: true },
      });
      const own = await queued({});
      await assert.rejects(queued({ taskId: task.id }), {
        code: 'E_INVALID',
      });

      const seen = [];
      for (const job of [rerun.id, child, followUp, cleanUp, own]) {
        const tied = await taskOf(t, job);
        seen.push(tied);
      }
      assert.deepEqual(seen, [task.id, task.id, null, null, null]);
    });

    it('notes the task on what its jobs used', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const task = await add(t, project, 'work');
      const jobId = await start(t, task);

      await t.services.usage.record({
        jobId,
        provider: 'claude',
        role: 'swarm',
        inputTokens: 1,
      });

      const row = await t.store.get('SELECT task_id FROM usage');
      assert.equal(row?.task_id, task.id);
    });

    it('counts a job as asked for by everybody who wrote its task', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const { tasks, people, jobs } = t.services;
      /**
       * @param {string} name - A person
       * @returns {Promise<{ by: string, personId: string, steer: boolean }>}
       * Them as a writer
       */
      const writer = async name => {
        const { id } = await people.create({ name, roles: ['member'] });

        return { by: `person:${id}`, personId: id, steer: true };
      };
      const cris = await writer('Cris');
      const lee = await writer('Lee');
      const ana = await writer('Ana');
      const task = await add(t, project, 'from Cris', cris);
      await tasks.update(
        { id: task.id, input: { revision: 1, body: 'Lee adds this' } },
        lee
      );
      // Saving what is there already writes nothing.
      await tasks.update(
        { id: task.id, input: { revision: 2, body: 'Lee adds this' } },
        ana
      );
      const read = await tasks.view(task.id);

      const id = await start(t, read, { by: ana.by });

      const job = await jobs.get(id);
      assert.deepEqual(job.metadata.askedFor, [cris.personId, lee.personId]);
      assert.ok(!job.requesterPersonId);
      const lane = await readLane(t, project);
      const part = /** @type {any} */ ({ id, requester: ana.by, people: [] });
      const ctx = /** @type {any} */ ({ services: t.services });
      const { names } = await askedBy(ctx, lane, [part]);
      assert.deepEqual(new Set(names), new Set([ana.by, cris.by, lee.by]));
    });
  });
}
