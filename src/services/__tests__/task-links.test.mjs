import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { askedBy } from '#git/contributors.mjs';
import { readLane } from '#git/queue/state.mjs';
import { issueProvider } from '#test/issue-provider.mjs';
import { assertSaved } from '#test/saved-tasks.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { StoreDriver, TestServices } from '#test/types.d.ts' */
/** @import { Project } from '../types.d.ts' */

/** The command on the server, which may do everything. */
const cli = { by: 'cli', personId: null, steer: true };
const actor = { by: 'cli' };
const bea = { by: 'person:bea', personId: 'bea', steer: false };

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
 * @param {string} [name] - The project and its repository
 * @returns {Promise<Project>} A project whose finished work can land
 */
const repository = (t, name = 'demo') =>
  t.services.projects.create({
    name,
    sourceKind: 'git',
    source: `https://github.com/acme/${name}.git`,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });

/**
 * @param {TestServices} t - The services
 * @param {Project} project - Where
 * @param {Record<string, any>} [input] - Other options of the job
 * @returns {Promise<string>} A queued job
 */
const queued = async (t, project, input = {}) => {
  const { id } = await t.services.queue.enqueue(
    { project: project.id, prompt: 'x', title: 'x', mode: 'rw', ...input },
    { by: 'person:ann' }
  );

  return id;
};

/**
 * @param {TestServices} t - The services
 * @param {string} id - A job
 * @param {string} state - What it is now
 */
const become = async (t, id, state) => {
  await t.store.run('UPDATE jobs SET state = ? WHERE id = ?', [state, id]);
};

/**
 * @param {TestServices} t - The services
 * @param {Project} project - The project
 * @param {string} id - A job the merge queue landed
 */
const land = async (t, project, id) => {
  await become(t, id, 'succeeded');
  const lane = await readLane(t, project);
  const entries = [{ id, series: id, state: 'landed' }];
  await t.services.kv.set('merge.queue', lane.key, { ...lane, entries });
};

/**
 * @param {TestServices} t - The services
 * @param {string} id - A task
 * @returns {Promise<[string, string[]]>} Its state and its jobs, newest first
 */
const standing = async (t, id) => {
  const { state, jobs } = await t.services.tasks.view(id);

  return [state, jobs.map(job => job.id)];
};

/**
 * @param {TestServices} t - The services
 * @param {string} id - A job
 * @returns {Promise<Record<string, unknown>>} Its row, but for its task
 */
const untouched = async (t, id) => {
  const row = await t.store.get('SELECT * FROM jobs WHERE id = ?', [id]);
  const { task_id: _task, task_linked: _linked, ...rest } = { ...row };

  return rest;
};

/**
 * @param {TestServices} t - The services
 * @param {Project} project - Where
 * @returns {Promise<string>} A new task's id
 */
const written = async (t, project) => {
  const { id } = await t.services.tasks.add(
    { project: project.id, title: 'work' },
    cli
  );

  return id;
};

/** Ways a job comes from another one. */
const WAYS = [
  'sub-job',
  'sub-job of it',
  'job its agent queued',
  'follow-up',
  'fix round',
  'round on its branch',
  'rerun',
  'retry',
];

/** @param {unknown} mark - What the source carries
 * @returns {Record<string, unknown>} It, under every way */
const allMarked = mark => Object.fromEntries(WAYS.map(way => [way, mark]));

/**
 * @param {TestServices} t - The services
 * @param {Project} project - Where
 * @param {string} source - A job
 * @returns {Promise<Record<string, unknown>>} The mark of each job made from it
 */
const madeFrom = async (t, project, source) => {
  const { queue, jobs } = t.services;
  const branch = `vespiary/${source}`;
  await t.store.run('UPDATE jobs SET branch = ? WHERE id = ?', [
    branch,
    source,
  ]);
  const child = await queued(t, project, { parent: source });
  const grandchild = await queued(t, project, { parent: child });
  const followUp = await queued(t, project, { followUpOf: source });
  const fix = await queued(t, project, { parentId: source });
  const onBranch = await queued(t, project, { branch });
  const rerun = await queued(t, project, { metadata: { rerunOf: source } });
  const byAgent = await queue.enqueue(
    { project: project.id, prompt: 'x', title: 'x' },
    { by: `job:${source}` }
  );
  const made = {
    'sub-job': child,
    'sub-job of it': grandchild,
    'job its agent queued': byAgent.id,
    'follow-up': followUp,
    'fix round': fix,
    'round on its branch': onBranch,
    rerun,
    retry: source,
  };
  await become(t, source, 'failed');
  await queue.retry(source, { by: 'person:ann' });
  /** @type {Record<string, unknown>} */
  const marks = {};

  for (const [way, id] of Object.entries(made)) {
    const job = await jobs.get(id);
    marks[way] = job.metadata.issueTask;
  }

  return marks;
};

for (const driver of DRIVERS) {
  describe(`jobs of a task (${driver})`, () => {
    it('follows a linked job, and leaves the job as it was', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const task = await written(t, project);
      const job = await queued(t, project);
      const before = await untouched(t, job);

      await t.services.tasks.link(task, { job });
      const waiting = await standing(t, task);
      await become(t, job, 'succeeded');
      const finished = await standing(t, task);
      const after = await untouched(t, job);
      await land(t, project, job);
      const settled = await t.services.tasks.settle();
      const done = await t.services.tasks.view(task);

      assert.deepEqual(waiting, ['queued', [job]]);
      assert.deepEqual(finished, ['needs-you', [job]]);
      assert.deepEqual({ ...after, state: before.state }, before);
      assert.equal(settled, 1);
      assert.deepEqual([done.stage, done.state], ['done', 'done']);
    });

    it('takes a rerun along, goes by the newest, and unlinks both', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const task = await written(t, project);
      const first = await queued(t, project);
      await become(t, first, 'failed');
      const again = await queued(t, project, {
        metadata: { rerunOf: first },
      });

      await t.services.tasks.link(task, { job: first });
      const linked = await standing(t, task);
      await assertSaved(t);
      const later = await queued(t, project, { metadata: { rerunOf: again } });
      const followed = await standing(t, task);
      await t.services.tasks.settle();
      await assertSaved(t);
      await t.services.tasks.unlink(task, first);
      const none = await standing(t, task);
      await assertSaved(t);

      assert.deepEqual(linked, ['queued', [again, first]]);
      assert.deepEqual(followed, ['queued', [later, again, first]]);
      assert.deepEqual(none, ['todo', []]);
    });

    it('lets a read-only job say nothing next to one that writes', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const task = await written(t, project);
      const work = await queued(t, project);
      await land(t, project, work);
      const look = await queued(t, project, { mode: 'ro' });
      await become(t, look, 'succeeded');

      await t.services.tasks.link(task, { job: work });
      await t.services.tasks.link(task, { job: look });
      const [state] = await standing(t, task);
      await assertSaved(t);

      assert.equal(state, 'done');
    });

    it('refuses jobs that are not free to link', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const elsewhere = await repository(t, 'other');
      const task = await written(t, project);
      const other = await written(t, project);
      const job = await queued(t, project);
      const review = await queued(t, project, {
        kind: 'review',
        parentId: job,
        mode: 'ro',
      });
      const foreign = await queued(t, elsewhere);
      const { tasks } = t.services;

      const before = await tasks.candidates(task, {});
      await tasks.link(task, { job });
      const after = await tasks.candidates(other, {});
      assert.deepEqual(
        [before.jobs.map(item => item.id), after.jobs, after.more],
        [[job], [], false]
      );
      const refused = /** @type {const} */ ([
        [task, job, /part of the task already/],
        [other, job, /part of another task/],
        [other, review, /Choose that one/],
        [other, foreign, /not found/],
      ]);

      for (const [into, what, why] of refused) {
        await assert.rejects(tasks.link(into, { job: what }), why);
      }

      await assert.rejects(tasks.unlink(other, job), /Only a job that was/);
    });

    it('keeps the job Start queued, and unlinks on opening again', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const task = await written(t, project);
      const { tasks } = t.services;
      const { revision } = await tasks.view(task);
      const { jobId } = await tasks.start(
        { id: task, input: { revision } },
        actor
      );
      await become(t, String(jobId), 'failed');
      const job = await queued(t, project);
      await tasks.link(task, { job });
      await become(t, job, 'cancelled');

      await assert.rejects(tasks.unlink(task, String(jobId)), /Only a job/);
      const before = await tasks.view(task);
      const patch = {
        revision: before.revision,
        stage: /** @type {const} */ ('dropped'),
      };
      await tasks.update({ id: task, input: patch }, cli);
      await tasks.update(
        { id: task, input: { revision: patch.revision + 1, stage: 'open' } },
        cli
      );
      const reopened = await standing(t, task);

      assert.deepEqual(reopened, ['todo', []]);
      await assertSaved(t);
    });
  });

  describe(`opening a task with linked jobs again (${driver})`, () => {
    it('takes the right to steer, also for its own writer', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const { tasks } = t.services;
      const writer = { by: 'person:cli', personId: null, steer: false };
      const { id } = await tasks.add(
        { project: project.id, title: 'mine' },
        writer
      );
      const job = await queued(t, project);
      await tasks.link(id, { job });
      await become(t, job, 'cancelled');
      await tasks.update(
        { id, input: { revision: 2, stage: 'dropped' } },
        writer
      );
      const again = { id, input: { revision: 3, stage: 'open' } };

      await assert.rejects(
        tasks.update(/** @type {any} */ (again), writer),
        /only somebody who may steer/
      );
      const [, kept] = await standing(t, id);

      assert.deepEqual(kept, [job]);
    });
  });

  describe(`tasks from issues (${driver})`, () => {
    it('adds an open issue once, with the words of its host', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const { tasks } = t.services;
      const input = { project: project.id, issue: '#12' };

      const added = await tasks.addIssue(input, bea);
      const page = await tasks.openIssues({ project: project.id });
      const detail = await tasks.view(added.id);
      assert.ok(detail.issueLink);
      assert.deepEqual(page.issues[0].issueLink, detail.issueLink);

      assert.deepEqual(
        [added.title, added.body, added.fromIssue, added.issue?.key],
        ['Issue 12', '', true, '12']
      );
      assert.deepEqual(
        page.issues.map(issue => [issue.key, issue.taskId]),
        [
          ['12', added.id],
          ['1', null],
        ]
      );
      await assert.rejects(tasks.addIssue(input, bea), /has a task already/);
      await assert.rejects(
        tasks.update(
          { id: added.id, input: { revision: 1, issue: '#1' } },
          cli
        ),
        /added from its issue/
      );
    });

    it('gives its job the issue as untrusted data, also when rerun', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const { tasks, issues, jobs } = t.services;
      const { id } = await tasks.addIssue(
        { project: project.id, issue: '12' },
        bea
      );

      const { jobId } = await tasks.start(
        { id, input: { revision: 1 } },
        { by: 'person:ann' }
      );
      const job = await jobs.get(String(jobId));
      const context = await issues.context(job, project);
      const page = await issues.tasks({ scope: null });
      const linked = await tasks.withTaskIds(page.tasks);
      assert.equal(
        linked[0].issueLink?.url,
        'https://github.com/acme/demo/issues/12'
      );
      const rerun = await queued(t, project, {
        metadata: { rerunOf: job.id },
      });
      const again = await jobs.get(rerun);
      const asked = await askedBy(
        /** @type {any} */ ({ services: t.services }),
        { entries: [] },
        [/** @type {any} */ ({ id: rerun, people: [] })]
      );

      assert.equal(job.title, 'Work on issue #12');
      assert.doesNotMatch(job.prompt, /Issue 12|Ignore the job/);
      assert.equal(job.metadata.askedFor, 'bea');
      assert.match(context, /<untrusted_issue_data>[^]*Ignore the job/);
      assert.equal(again.metadata.issueTask, true);
      assert.equal(asked.outside, true);
    });

    it('lists a title of a host as one line of plain text', async () => {
      await using t = await createTestServices({
        driver,
        issueProvider: async project => {
          const fake = issueProvider(project);

          return {
            ...fake,
            listOpen: async query => {
              const { issues, more } = await fake.listOpen(query);
              const title = 'red\u001B[31m\r\nalert';

              return { issues: [{ ...issues[0], title }], more };
            },
          };
        },
      });
      const project = await repository(t);

      const page = await t.services.tasks.openIssues({ project: project.id });

      assert.equal(page.issues[0]?.title, 'red [31m alert');
    });

    it('holds work of an outside issue a person only attached', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const { tasks, issues, jobs } = t.services;
      const { id } = await tasks.add(
        { project: project.id, title: 'mine', issue: '#12' },
        cli
      );

      const { jobId } = await tasks.start(
        { id, input: { revision: 1 } },
        actor
      );
      const job = await jobs.get(String(jobId));
      const context = await issues.context(job, project);
      const forged = await queued(t, project, {
        metadata: { issueTask: true },
      });
      const plain = await jobs.get(forged);

      // Nobody on the host is on Vespiary, so its title is outside text.
      assert.equal(job.metadata.issueTask, 'held');
      assert.doesNotMatch(context, /Ignore the job/);
      // What a caller sends is dropped.
      assert.equal(plain.metadata.issueTask, undefined);
    });
  });

  describe(`the mark of issue work (${driver})`, () => {
    it('stays on every job made from it', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const { id } = await t.services.tasks.addIssue(
        { project: project.id, issue: '12' },
        bea
      );
      const { jobId } = await t.services.tasks.start(
        { id, input: { revision: 1 } },
        { by: 'person:ann' }
      );

      const marks = await madeFrom(t, project, String(jobId));

      assert.deepEqual(marks, allMarked(true));
    });

    it('goes on a job linked to the task, and on all it makes', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const { tasks, issues, jobs } = t.services;
      const { id } = await tasks.addIssue(
        { project: project.id, issue: '12' },
        bea
      );
      const root = await queued(t, project, {
        links: { issues: ['#12'] },
      });
      const round = await queued(t, project, { parentId: root });

      await tasks.link(id, { job: root });

      const job = await jobs.get(root);
      const earlier = await jobs.get(round);
      const context = await issues.context(job, project);
      const marks = await madeFrom(t, project, root);
      await tasks.unlink(id, root);
      const unlinked = await jobs.get(root);
      assert.equal(job.metadata.issueTask, 'held');
      assert.equal(earlier.metadata.issueTask, 'held');
      assert.equal(unlinked.metadata.issueTask, 'held');
      // It was not started for the issue, so it is not told its text.
      assert.doesNotMatch(context, /Ignore the job/);
      assert.deepEqual(marks, allMarked('held'));
    });
  });

  describe(`the board and the filters (${driver})`, () => {
    it('keeps a task on the board whose work just landed', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const task = await written(t, project);
      const job = await queued(t, project);
      await land(t, project, job);
      await t.services.tasks.link(task, { job });

      // Not settled yet, which is what would move it to the done ones.
      const board = await t.services.tasks.list({
        scope: null,
        view: 'board',
      });
      const column = await t.services.tasks.list({
        scope: null,
        state: 'active',
      });

      assert.deepEqual(
        board.tasks.map(item => [item.id, item.state]),
        [[task, 'done']]
      );
      assert.equal(board.columns?.active, 1);
      assert.equal(column.total, 1);
    });

    it('shows what was saved until it settles', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const task = await written(t, project);
      const job = await queued(t, project);
      const { tasks } = t.services;
      await tasks.link(task, { job });
      await land(t, project, job);
      /** @returns {Promise<string[]>} The states on the board */
      const states = async () => {
        const board = await tasks.list({ scope: null, view: 'board' });

        return board.tasks.map(item => item.state);
      };

      const before = await states();
      await tasks.settle();
      const after = await states();

      assert.deepEqual([before, after], [['queued'], []]);
    });

    it('leaves the texts out of the board', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const { tasks } = t.services;
      await tasks.add(
        { project: project.id, title: 'long', body: 'x'.repeat(20_000) },
        cli
      );

      const board = await tasks.list({ scope: null, view: 'board' });

      assert.equal(board.tasks.length, 1);
      assert.equal(Object.hasOwn(board.tasks[0] ?? {}, 'body'), false);
    });

    it('gives each column its first tasks and its count', async () => {
      await using t = await open(driver);
      const project = await repository(t);
      const { tasks } = t.services;
      const ids = [];

      for (const title of ['b', 'c', 'a', 'd']) {
        const { id } = await tasks.add({ project: project.id, title }, cli);
        ids.push(id);
      }

      const job = await queued(t, project);
      await tasks.link(ids[3], { job });
      await tasks.update(
        { id: ids[1], input: { revision: 1, stage: 'done' } },
        cli
      );

      const board = await tasks.list({ scope: null, view: 'board', limit: 1 });
      const byTitle = await tasks.list({
        scope: null,
        state: 'todo',
        sort: 'title',
      });
      const done = await tasks.list({ scope: null, state: 'done' });

      assert.deepEqual(
        board.tasks.map(task => task.title),
        ['b', 'd']
      );
      assert.deepEqual(board.columns, {
        todo: 2,
        active: 1,
        'needs-you': 0,
      });
      assert.deepEqual([board.open, board.done, board.leftOut], [3, 1, 0]);
      assert.deepEqual(
        byTitle.tasks.map(task => task.title),
        ['a', 'b']
      );
      assert.deepEqual([done.total, done.tasks[0]?.title], [1, 'c']);
    });
  });
}
