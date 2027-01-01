import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { adoptQueues } from '#git/queue/adoption.mjs';
import { control } from '#git/queue/control.mjs';
import { supersede } from '#git/queue/hygiene.mjs';
import { laneFor } from '#git/queue/policy.mjs';
import { readLane } from '#git/queue/state.mjs';
import { issueProvider } from '#test/issue-provider.mjs';
import { finish, head } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { Entry } from '#git/queue/merge.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { StoreDriver, TestServices } from '#test/types.d.ts' */
/** @import { Project } from '../types.d.ts' */
/** @import { Job, LeasedJob } from '../models.d.ts' */
/** @import { RunResult } from '../../store/types.d.ts' */
/** @import { Landing } from '../issues/types.d.ts' */

const by = { by: 'cli' };
const active = { state: 'in-progress', landed: null };
const attention = { state: 'needs-attention', landed: null };
const landed = { state: 'finished', landed: true };
/** What a task of finished work says when its queue did not land it. */
const waiting = { state: 'finished', landed: false };
const approved = { state: 'succeeded', review_status: 'approved' };

/**
 * Services whose git host answers without the network, under the account
 * `account.id` names.
 *
 * @param {StoreDriver} [driver] - The database
 * @returns {Promise<TestServices & { account: { id: string; }; }>} The services and the account.
 */
const open = async driver => {
  const account = { id: 'account-1' };
  const t = await createTestServices({
    driver,
    issueProvider: async project => {
      const adapter = issueProvider(project);
      adapter.repo.connectionId = account.id;

      return adapter;
    },
  });

  return Object.assign(t, { account });
};

/**
 * A project of a repository on GitHub.
 *
 * @param {TestServices} t - The services
 * @param {string} name - Its name, and its repository's
 * @param {Parameters<TestServices['services']['projects']['create']>[0]['providerOverrides']} [overrides]
 * - Its own settings
 * @returns {Promise<Project>} The created project.
 */
const repository = (t, name, overrides = {}) =>
  t.services.projects.create({
    name,
    sourceKind: 'git',
    source: `https://github.com/acme/${name}.git`,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: overrides,
  });

const queued = { mergeQueue: { enabled: true } };

/**
 * Moves a repository with waiting work after its owner confirms the new queue.
 *
 * @param {TestServices} t - The services
 * @param {Project} project - The project with queued work
 * @returns {Promise<void>}
 */
const moveRepository = async (t, project) => {
  const { projects } = t.services;
  const patch = { source: 'https://example.org/moved' };
  await assert.rejects(projects.update(project.id, patch), {
    code: 'E_FORBIDDEN',
    message: /Only an owner/,
  });
  await projects.update(project.id, patch, {
    confirmLoosening: async ({ sentence }) => {
      assert.match(
        sentence,
        /Change the source of demo, which starts its merge queue empty/
      );
    },
  });
};

/**
 * Queues a job linked to issues.
 *
 * @param {TestServices} t - The services
 * @param {Project} project - Its project
 * @param {string[]} issues - The references
 * @param {Record<string, any>} [input] - Other options of the job
 * @returns {Promise<Job>} The queued job.
 */
const linked = (t, project, issues, input = {}) =>
  t.services.queue.enqueue(
    {
      project: project.id,
      title: `Work on ${issues.join(' ')}`,
      prompt: 'edit',
      links: { issues },
      ...input,
    },
    by
  );

/**
 * Writes columns of a job.
 *
 * @param {TestServices} t - The services
 * @param {string} id - The job
 * @param {Record<string, any>} columns - The values
 * @returns {Promise<RunResult>} The result of the write.
 */
const set = (t, id, columns) =>
  t.store.run(
    `UPDATE jobs SET ${Object.keys(columns)
      .map(name => `${name} = ?`)
      .join(', ')} WHERE id = ?`,
    [...Object.values(columns), id]
  );

/**
 * Makes a job approved work on a branch of its own, which others can continue.
 *
 * @param {TestServices} t - The services
 * @param {string} id - The job
 * @returns {Promise<RunResult>} The result of the write.
 */
const publish = (t, id) =>
  set(t, id, {
    ...approved,
    branch: `vespiary/${id}`,
    finished_at: t.clock.now(),
  });

/**
 * Fills a project's merge queue.
 *
 * @param {TestServices} t - The services
 * @param {Project} project - The project
 * @param {(Partial<Entry> & { id: string })[]} entries - Its entries
 * @param {string} [base] - The branch they land on
 */
const enroll = async (t, project, entries, base) => {
  const lane = await readLane(t, project, base);
  await t.services.kv.set('merge.queue', lane.key, { ...lane, entries });
};

/**
 * The tasks by issue number, each cut to what most tests compare.
 *
 * @param {TestServices} t - The services
 * @returns {Promise<{ [k: string]: { state: "finished" | "in-progress" | "needs-attention"; landed: boolean | null; }; }>} The compared fields by issue number.
 */
const outcomes = async t => {
  const { tasks } = await t.services.issues.tasks({ scope: null, limit: 100 });

  return Object.fromEntries(
    tasks.map(task => [task.key, { state: task.state, landed: task.landed }])
  );
};

for (const driver of DRIVERS) {
  describe(`tasks (${driver})`, () => {
    it('gives each issue a state from its job, review and merge queue entry', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo', queued);
      /** @type {[Record<string, any>, string | null, object][]} */
      const cases = [
        [{ state: 'queued' }, null, active],
        [{ state: 'leased' }, null, active],
        [{ state: 'running' }, null, active],
        [{ state: 'succeeded', review_status: 'reviewing' }, null, active],
        [approved, 'waiting', active],
        [approved, 'checking', active],
        [approved, 'repairing', active],
        [approved, 'landing', active],
        // Nothing goes on here until somebody decides or resumes.
        .../** @type {[Record<string, any>, null, object][]} */ (
          [
            'needs owner',
            'needs owner decision',
            'fix failed',
            'review cancelled',
            'paused',
          ].map(status => [
            { state: 'succeeded', review_status: status },
            null,
            attention,
          ])
        ),
        [approved, 'needs decision', attention],
        [{ state: 'failed' }, null, attention],
        [{ state: 'cancelled' }, null, attention],
        [{ state: 'parked' }, null, attention],
        [{ state: 'succeeded', review_status: 'stopped' }, null, attention],
        [{ state: 'succeeded', review_status: 'blocked' }, null, attention],
        [{ state: 'succeeded', review_status: 'superseded' }, null, attention],
        [{ state: 'succeeded', review_status: 'stuck' }, null, attention],
        [approved, 'failed', attention],
        [approved, 'unknown: verify', attention],
        [approved, 'needs verification', attention],
        [approved, 'landed', landed],
        [approved, 'landed-equivalent', landed],
        // Deleting a landed branch dismisses its approval.
        [{ state: 'succeeded', review_status: 'superseded' }, 'landed', landed],
        [{ state: 'succeeded', review_status: 'fix failed' }, 'landed', landed],
        [approved, 'removed', waiting],
        [approved, 'retired', waiting],
        [approved, null, waiting],
        [{ state: 'succeeded' }, null, waiting],
        [
          { state: 'succeeded', mode: 'ro' },
          null,
          { state: 'finished', landed: null },
        ],
      ];
      const entries = [];
      for (const [index, [columns, state]] of cases.entries()) {
        const job = await linked(t, project, [`#${index + 1}`], {
          mode: 'rw',
        });
        await set(t, job.id, columns);
        if (state) {
          entries.push({ id: job.id, series: job.id, state });
        }
      }
      await enroll(t, project, entries);

      const seen = await outcomes(t);
      assert.deepEqual(
        seen,
        Object.fromEntries(
          cases.map(([, , expected], index) => [index + 1, expected])
        )
      );
    });

    it('goes by the newest work unless something is still in progress', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const first = await linked(t, project, ['#1', '#2', '#3']);
      const second = await linked(t, project, ['#1', '#2']);
      const third = await linked(t, project, ['#2']);
      await set(t, first.id, { state: 'running' });
      await set(t, second.id, { state: 'failed' });
      await set(t, third.id, { state: 'succeeded' });
      const before = await outcomes(t);
      assert.equal(before[1].state, 'in-progress');

      await set(t, first.id, { state: 'succeeded' });
      const seen = await outcomes(t);
      assert.deepEqual(seen, {
        1: { state: 'needs-attention', landed: null },
        // No merge queue, so nothing says whether it landed.
        2: { state: 'finished', landed: null },
        3: { state: 'finished', landed: null },
      });

      await set(t, first.id, { review_status: 'needs owner' });
      const undecided = await outcomes(t);
      assert.deepEqual(
        undecided,
        { 1: attention, 2: attention, 3: attention },
        'newer work does not hide a decision someone has to make'
      );
    });

    it('counts a linked review or merge queue job as the job it serves', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo', queued);
      const work = await linked(t, project, ['#1'], { mode: 'rw' });
      const review = await linked(t, project, ['#1'], {
        kind: 'review',
        parentId: work.id,
      });
      const integration = await linked(t, project, ['#1'], {
        parentId: work.id,
      });
      await set(t, work.id, approved);
      await set(t, integration.id, { created_by: 'merge-queue' });
      await enroll(t, project, [
        { id: work.id, series: work.id, state: 'landed' },
      ]);
      for (const child of [review, integration]) {
        await set(t, review.id, { state: 'failed' });
        await set(t, integration.id, { state: 'failed' });
        const over = await t.services.issues.tasks({ scope: null });
        assert.deepEqual(
          over.tasks.map(task => [task.state, task.jobs.map(job => job.id)]),
          [['finished', [work.id]]]
        );

        await set(t, child.id, { state: 'running' });
        const running = await outcomes(t);
        assert.deepEqual(running, { 1: active }, child.kind);
      }
    });

    it('dates a task by its linked jobs and the work they serve', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const work = await linked(t, project, []);
      const review = await linked(t, project, ['#1'], {
        kind: 'review',
        parentId: work.id,
      });
      for (const [reviewed, worked] of [
        [1, 2],
        [2, 1],
      ]) {
        await set(t, review.id, { updated_at: reviewed });
        await set(t, work.id, { updated_at: worked });
        const { tasks } = await t.services.issues.tasks({ scope: null });
        assert.deepEqual(
          tasks.map(task => task.lastActivityAt),
          [2]
        );
      }
    });

    it('keeps the state of a landed job apart from work that continues it', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo', queued);
      const first = await linked(t, project, ['#1'], { mode: 'rw' });
      await publish(t, first.id);
      const second = await linked(t, project, ['#2'], {
        mode: 'rw',
        parentId: first.id,
      });
      await publish(t, second.id);
      const fix = await linked(t, project, ['#2'], {
        mode: 'rw',
        parentId: second.id,
      });
      await publish(t, fix.id);
      await set(t, fix.id, { review_root: second.id });
      // The queue gives all work on a branch the series of its first job.
      const series = first.id;
      for (const [state, expected] of /** @type {[string, object][]} */ ([
        ['waiting', active],
        ['failed', attention],
        ['removed', waiting],
        ['landed', landed],
      ])) {
        await enroll(t, project, [
          { id: fix.id, series, state },
          { id: first.id, series, state: 'landed' },
        ]);
        const seen = await outcomes(t);
        assert.deepEqual(seen, { 1: landed, 2: expected }, state);
      }

      await enroll(t, project, [
        { id: first.id, series, state: 'removed' },
        { id: second.id, series, state: 'waiting' },
      ]);
      const followed = await outcomes(t);
      assert.deepEqual(
        followed,
        { 1: active, 2: active },
        'work out of the queue goes by what continues it'
      );
      await enroll(t, project, [
        { id: fix.id, series, state: 'waiting' },
        { id: second.id, series, state: 'landed' },
      ]);
      const continued = await outcomes(t);
      assert.deepEqual(continued[1], landed);
    });

    it('goes by the jobs built on work that is not in the queue itself', async () => {
      await using t = await open(driver);
      const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
      const project = await repository(t, 'demo', queued);
      /** @type {Entry[]} */
      const entries = [];
      /** @param {string} id - Approved work, which replaces all on that branch */
      const add = async id => {
        await publish(t, id);
        const lane = await readLane(t, project);
        const entry = /** @type {Entry} */ ({
          id,
          head: 'a'.repeat(40),
          state: 'waiting',
          depends: /** @type {string[]} */ ([]),
        });
        entries.push(entry);
        const job = await t.services.jobs.get(id);
        await supersede(ctx, { ...lane, entries }, job, entry);
      };
      /** @param {string} state - Where the newest entry gets
       * @param {object} expected - What that makes of the stack */
      const reach = async (state, expected) => {
        const newest = entries.at(-1);
        assert.ok(newest);
        newest.state = state;
        for (const rows of [entries, [newest]]) {
          await enroll(t, project, rows);
          const seen = await outcomes(t);
          assert.deepEqual(
            seen,
            // The queue replaced #4 as well, but nothing is built on it.
            { 1: expected, 2: expected, 3: expected, 4: waiting },
            `${state}, ${rows.length} queued`
          );
        }
      };
      const states = /** @type {[string, object][]} */ ([
        ['waiting', active],
        ['needs decision', attention],
        ['removed', waiting],
        ['landed', landed],
        ['failed', attention],
      ]);

      /** @param {string} issue - What it works on
       * @param {string} [parentId] - The job whose branch it continues
       * @returns {Promise<string>} The job's id.
       */
      const work = async (issue, parentId) => {
        const { id } = await linked(t, project, [issue], {
          mode: 'rw',
          parentId,
        });
        await add(id);

        return id;
      };

      const first = await work('#1');
      await work('#4', first);
      const second = await work('#2', first);
      const third = await work('#3', second);
      for (const [state, expected] of states) {
        await reach(state, expected);
      }

      await control(ctx, { action: 'fix', id: third }, 'cli', true);
      const [fix] = await t.services.queue.list();
      assert.equal(fix.parentId, third);
      const repair = await t.services.queue.enqueue(
        {
          project: project.id,
          title: 'Repair the checks',
          prompt: 'edit',
          parentId: fix.id,
          metadata: { mergeHead: head },
        },
        { by: 'merge-queue' }
      );
      for (const id of [fix.id, repair.id]) {
        await add(id);
        for (const [state, expected] of states) {
          await reach(state, expected);
        }
      }

      await reach('landed', landed);
      await t.services.projects.update(project.id, {
        providerOverrides: { mergeQueue: { enabled: true, approvalHours: 4 } },
      });
      const kept = await outcomes(t);
      assert.deepEqual(kept, { 1: landed, 2: landed, 3: landed, 4: waiting });
    });

    it('does not follow a job that only read the work', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo', queued);
      const work = await linked(t, project, ['#1'], { mode: 'rw' });
      const study = await linked(t, project, ['#3'], {
        mode: 'ro',
        parentId: work.id,
      });
      // It starts at the base branch, without the commits of the first job.
      const next = await linked(t, project, ['#2'], {
        mode: 'rw',
        parentId: study.id,
      });
      for (const { id } of [work, study, next]) {
        await set(t, id, approved);
      }
      await enroll(t, project, [
        { id: work.id, series: work.id, state: 'superseded' },
        { id: next.id, series: work.id, state: 'landed' },
      ]);
      const seen = await outcomes(t);
      assert.deepEqual(seen, {
        1: waiting,
        2: landed,
        3: { state: 'finished', landed: null },
      });
    });

    it('does not follow a job that started without the work', async () => {
      await using t = await open(driver);
      const { queue } = t.services;
      const project = await repository(t, 'demo', queued);
      /**
       * Starts the next job in the queue.
       *
       * @returns {Promise<LeasedJob>} The leased job.
       */
      const begin = async () => {
        const job = await queue.lease({ nodeId: 'node' });
        assert.ok(job);
        t.clock.advance(1000);
        await queue.markRunning(job.id, job.leaseToken, {
          branch: `vespiary/${job.id}`,
        });

        return job;
      };
      /** @param {Awaited<ReturnType<typeof begin>>} job - Work that is done */
      const end = async job => {
        t.clock.advance(1000);
        await queue.complete(job.id, job.leaseToken);
        await set(t, job.id, approved);
      };
      const entries = [];
      for (const [
        index,
        { early = false, named = false, together = false },
      ] of [
        // Without a branch to continue, the later job starts at the target.
        { early: true },
        // The branch is there, but not what the first job puts on it.
        { together: true },
        {},
        { early: true, named: true },
      ].entries()) {
        const first = await linked(t, project, [`#${index + 1}`], {
          mode: 'rw',
        });
        const follow = () =>
          linked(t, project, [], {
            mode: 'rw',
            parentId: first.id,
            ...(named && { baseRef: `vespiary/${first.id}` }),
          });
        let next;
        if (early) {
          next = await follow();
        }
        const running = await begin();
        assert.equal(running.id, first.id);
        if (!next) {
          next = await follow();
        }
        let later;
        if (together) {
          later = await begin();
        }
        await end(running);
        if (!later) {
          later = await begin();
        }
        assert.equal(later.id, next.id);
        await end(later);
        entries.push(
          { id: first.id, series: first.id, state: 'superseded' },
          { id: next.id, series: first.id, state: 'landed' }
        );
      }
      await enroll(t, project, entries);
      const seen = await outcomes(t);
      assert.deepEqual(seen, {
        1: waiting,
        2: waiting,
        3: landed,
        4: landed,
      });
    });

    it('says nothing about landing once a job that would tell was deleted', async () => {
      const untold = { state: 'finished', landed: null };
      for (const { parents, states, deleted, expected } of [
        {
          parents: [-1, 0, 0, 1],
          states: ['superseded', 'superseded', 'superseded', 'landed'],
          deleted: 3,
          expected: { 1: untold, 2: untold, 3: untold },
        },
        {
          // The last job is newer than the one that landed, so not part of it.
          parents: [-1, 0, 0],
          states: [null, 'landed', 'removed'],
          deleted: 1,
          expected: { 1: untold, 3: waiting },
        },
        {
          parents: [-1, 0, 1],
          states: ['superseded', null, 'landed'],
          deleted: 1,
          expected: { 1: untold, 3: landed },
        },
        {
          // The last job still says that it continues the first one.
          parents: [-1, 0, 0],
          states: ['superseded', 'superseded', 'landed'],
          deleted: 1,
          expected: { 1: landed, 3: landed },
        },
        {
          // What replaced the work never landed either.
          parents: [-1, 0],
          states: ['superseded', 'removed'],
          deleted: 1,
          expected: { 1: waiting },
        },
      ]) {
        await using t = await open(driver);
        const project = await repository(t, 'demo', queued);
        /** @type {string[]} */
        const ids = [];
        for (const [index, parent] of parents.entries()) {
          const { id } = await linked(t, project, [`#${index + 1}`], {
            mode: 'rw',
            parentId: ids[parent],
          });
          await publish(t, id);
          ids.push(id);
        }
        await enroll(
          t,
          project,
          states.flatMap((state, index) =>
            state ? [{ id: ids[index], series: ids[0], state }] : []
          )
        );

        await t.services.jobs.remove({ ids: [ids[deleted]] }, by);
        const seen = await outcomes(t);
        assert.deepEqual(seen, expected);

        await t.services.projects.update(project.id, {
          providerOverrides: {
            mergeQueue: { enabled: true, approvalHours: 4 },
          },
        });
        const kept = await outcomes(t);
        assert.deepEqual(kept, expected, 'in the queue of older settings');
      }
    });

    it('asks for attention while the merge queue is paused', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo', queued);
      const states = ['waiting', 'checking', 'landed', 'removed'];
      const entries = [];
      for (const [index, state] of states.entries()) {
        const { id } = await linked(t, project, [`#${index + 1}`], {
          mode: 'rw',
        });
        await set(t, id, approved);
        entries.push({ id, series: id, state });
      }
      await enroll(t, project, entries);
      const lane = await readLane(t, project);
      await t.services.kv.set('merge.queue', lane.key, {
        ...lane,
        paused: true,
      });
      const seen = await outcomes(t);
      assert.deepEqual(seen, {
        1: attention,
        2: attention,
        3: landed,
        4: waiting,
      });

      const newer = await linked(t, project, ['#1']);
      await set(t, newer.id, { state: 'succeeded' });
      const hidden = await outcomes(t);
      assert.deepEqual(
        hidden[1],
        attention,
        'newer work does not hide that the queue waits for somebody'
      );
    });

    it('says where the merge queue has each job', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo', queued);
      const again = { state: 'succeeded', review_status: 'reviewing' };
      const cases = /** @type {[object, string | null, string | null][]} */ ([
        [approved, 'waiting', 'moving'],
        [approved, 'landing', 'moving'],
        [approved, 'needs decision', 'undecided'],
        [approved, 'failed', 'failed'],
        [approved, 'blocked', 'failed'],
        // The queue cannot tell whether these landed.
        [approved, 'unknown: verify', 'unverified'],
        [approved, 'needs verification', 'unverified'],
        [approved, 'landed', 'landed'],
        [approved, 'removed', null],
        [approved, null, null],
        // What failed is history once the job is reviewed again.
        [again, 'failed', null],
      ]);
      const entries = [];
      for (const [index, [columns, state]] of cases.entries()) {
        const { id } = await linked(t, project, [`#${index + 1}`], {
          mode: 'rw',
        });
        await set(t, id, columns);
        if (state) {
          entries.push({ id, series: id, state });
        }
      }
      await enroll(t, project, entries);
      /**
       * The place of each issue's job.
       * @returns {Promise<{ [k: string]: Landing | null; }>} The place of each job by issue.
       */
      const landings = async () => {
        const { tasks } = await t.services.issues.tasks({
          scope: null,
          limit: 100,
        });

        return Object.fromEntries(
          tasks.map(({ key, jobs }) => [key, jobs[0].landing])
        );
      };
      const seen = await landings();
      assert.deepEqual(
        seen,
        Object.fromEntries(
          cases.map(([, , expected], index) => [index + 1, expected])
        )
      );

      const lane = await readLane(t, project);
      await t.services.kv.set('merge.queue', lane.key, {
        ...lane,
        paused: true,
      });
      const paused = await landings();
      assert.deepEqual(
        [paused[1], paused[3], paused[4], paused[8]],
        ['paused', 'undecided', 'failed', 'landed']
      );
    });

    it('names the job first that the state comes from, then the newest', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const jobs = [];
      for (let i = 0; i < 7; i++) {
        const job = await linked(t, project, ['#1']);
        await set(t, job.id, { state: 'succeeded' });
        jobs.unshift(job.id);
      }
      /**
       * The jobs the task names.
       * @returns {Promise<string[]>} The names of the task's jobs.
       */
      const named = async () => {
        const { tasks } = await t.services.issues.tasks({ scope: null });

        return tasks[0].jobs.map(job => job.id);
      };
      const newest = await named();
      assert.deepEqual(newest, jobs.slice(0, 5));

      const oldest = jobs[6];
      for (const columns of [
        { state: 'running' },
        { state: 'succeeded', review_status: 'needs owner' },
      ]) {
        await set(t, oldest, columns);
        const seen = await named();
        assert.deepEqual(seen, [oldest, ...jobs.slice(0, 4)]);
      }
    });

    it('reads the queue of every base branch', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo', {
        mergeQueue: { enabled: true, baseBranches: ['main', 'release'] },
      });
      const { id } = await linked(t, project, ['#1'], { mode: 'rw' });
      await set(t, id, approved);
      for (const [one, other, expected] of [
        ['waiting', 'failed', active],
        ['waiting', 'landed', active],
        ['waiting', 'removed', active],
        ['waiting', 'needs decision', active],
        ['failed', 'landed', attention],
        ['landed', 'removed', landed],
      ]) {
        for (const states of [
          [one, other],
          [other, one],
        ]) {
          for (const [index, base] of ['main', 'release'].entries()) {
            const entry = { id, series: id, state: String(states[index]) };
            await enroll(t, project, [entry], base);
          }
          const seen = await outcomes(t);
          assert.deepEqual(seen, { 1: expected }, states.join(', '));
        }
      }
    });

    it('does without the merge queue in a project that pushes nothing', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo', queued);
      const job = await linked(t, project, ['#1'], { mode: 'rw' });
      await set(t, job.id, approved);
      await t.services.projects.update(project.id, { pushBranches: false });
      const seen = await outcomes(t);
      assert.deepEqual(seen, { 1: { state: 'finished', landed: null } });
    });

    it('makes one task of the jobs on an issue, also after the account was reconnected', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const first = await linked(t, project, ['#12']);
      t.account.id = 'account-2';
      t.clock.advance(1000);
      const second = await linked(t, project, ['#12']);

      const page = await t.services.issues.tasks({ scope: null });
      assert.equal(page.total, 1);
      const [task] = page.tasks;
      assert.equal(task.projectId, project.id);
      assert.equal(task.key, '12');
      assert.equal(task.url, 'https://github.com/acme/demo/issues/12');
      assert.deepEqual(
        task.jobs.map(job => job.id),
        [second.id, first.id]
      );
      assert.equal(task.jobCount, 2);
      assert.equal(task.lastActivityAt, second.updatedAt);
      assert.deepEqual(
        task.links.issues.map(issue => issue.connectionId),
        ['account-2', 'account-1']
      );
    });

    it('counts a fix as part of the work it fixes, whatever its commit says', async () => {
      await using t = await open(driver);
      const { queue, reviews, issues, jobs } = t.services;
      const project = await repository(t, 'demo', {
        ...queued,
        review: { enabled: true, convergence: 'strict' },
      });
      const root = await linked(t, project, ['#12'], { mode: 'rw' });
      await finish(t, 'done', { commit: head, pushed: true });
      await reviews.tick();
      await finish(
        t,
        `1. src/job.mjs:90 — crash\nRelease blocker: yes\nReproduction: open a job\nSuggested fix: check the value\nVERDICT: CHANGES REQUESTED ${head}`
      );
      await reviews.tick();
      const [fix] = await queue.list();
      assert.equal(fix.autopilot?.root, root.id);
      await finish(t, 'B1 fixed', {
        commit: 'b'.repeat(40),
        commits: 1,
        pushed: true,
        issueText: 'fixes #12, fixes #30',
      });
      // Commit text is read after the job completed, without waiting for it.
      await waitUntil(async () => {
        const saved = await jobs.get(fix.id);

        return saved.links?.issues.length === 2;
      });

      const page = await issues.tasks({ scope: null });
      assert.deepEqual(
        page.tasks.map(({ key, state }) => [key, state]),
        [['12', 'in-progress']],
        'commit text alone makes no task'
      );
      assert.deepEqual(
        page.tasks[0].jobs.map(job => job.id),
        [root.id]
      );

      // The approved work is the fix, so the queue holds the fix. PostgreSQL
      // cannot read half a character as JSON, and a reviewer may write one.
      await set(t, root.id, {
        review_status: 'approved',
        review_data: JSON.stringify({ workId: fix.id, history: ['\ud83d'] }),
      });
      for (const entry of [
        { id: fix.id, series: root.id, state: 'landed' },
        { id: fix.id, state: 'landed' },
      ]) {
        await enroll(t, project, [entry]);
        const seen = await outcomes(t);
        assert.deepEqual(seen, { 12: landed });
      }

      const other = await linked(t, project, ['#30']);
      await set(t, other.id, { state: 'succeeded' });
      const { tasks } = await issues.tasks({ scope: null, q: '/30' });
      assert.deepEqual(
        tasks[0].jobs.map(job => job.id),
        [other.id, root.id],
        'an existing task shows it'
      );
    });

    it('makes a task of an issue someone chose without the right to write to it', async () => {
      await using t = await open(driver);
      const { issues, jobs, queue } = t.services;
      const project = await repository(t, 'demo');
      await queue.enqueue(
        {
          project: project.id,
          title: 'From chat',
          prompt: 'edit',
          links: { issues: ['#1'] },
        },
        { by: 'orchestrator', authorizeIssueDelivery: false }
      );
      const found = await queue.enqueue(
        { project: project.id, title: 'Plain', prompt: 'edit' },
        by
      );
      await issues.discover(found, 'fixes #2');
      await queue.cancel(found.id, by);
      const copy = await queue.rerun(found.id, by);
      assert.equal(copy.links?.issues[0].key, '2');
      const seen = await outcomes(t);
      assert.deepEqual(Object.keys(seen), ['1'], 'nor does a copy of the job');

      const chosen = await issues.resolve({ issues: ['#2'] }, project, {
        scope: null,
        authorized: false,
      });
      const job = await jobs.get(found.id);
      await issues.add(job, chosen.issues, { actor: 'chat', via: 'mcp' });
      const now = await outcomes(t);
      assert.deepEqual(Object.keys(now), ['1', '2']);
    });

    it('leaves out pull requests', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const job = await linked(t, project, ['#1']);
      const [issue] = job.links?.issues ?? [];
      await t.services.issues.add(
        job,
        [
          {
            ...issue,
            kind: 'pull',
            key: '7',
            url: 'https://github.com/acme/demo/pull/7',
          },
        ],
        { actor: 'cli', via: 'test' }
      );
      const seen = await outcomes(t);
      assert.deepEqual(Object.keys(seen), ['1']);
    });

    it('filters, counts and pages without asking the git host', async () => {
      await using t = await open(driver);
      const alpha = await repository(t, 'alpha');
      const beta = await repository(t, 'beta');
      for (const [index, state] of [
        'queued',
        'failed',
        'succeeded',
        'succeeded',
      ].entries()) {
        t.clock.advance(1000);
        const job = await linked(t, index === 3 ? beta : alpha, [
          `#${index + 1}`,
        ]);
        await set(t, job.id, { state });
      }
      const { issues } = t.services;
      /**
       * @param {Record<string, any>} query
       * @returns {Promise<(number | string[])[]>} The keys of the listed tasks.
       */
      const keys = async query => {
        const page = await issues.tasks({ scope: null, ...query });

        return [page.tasks.map(task => task.key), page.total];
      };

      const all = await issues.tasks({ scope: null });
      assert.deepEqual(all.counts, {
        'in-progress': 1,
        'needs-attention': 1,
        finished: 2,
      });
      assert.equal(all.truncated, false);
      assert.deepEqual(
        all.tasks.map(task => task.key),
        ['4', '3', '2', '1'],
        'the latest activity comes first'
      );
      const finished = await keys({ state: 'finished' });
      assert.deepEqual(finished, [['4', '3'], 2]);
      const ofAlpha = await issues.tasks({
        scope: null,
        project: alpha.id,
        state: 'finished',
      });
      assert.equal(ofAlpha.total, 1);
      assert.deepEqual(
        ofAlpha.counts,
        { 'in-progress': 1, 'needs-attention': 1, finished: 1 },
        'the counts keep the other states'
      );
      const failed = await issues.tasks({ scope: null, q: '#2' });
      assert.deepEqual(
        failed.counts,
        { 'in-progress': 0, 'needs-attention': 1, finished: 0 },
        'but not what the search leaves out'
      );
      const second = await keys({ offset: 1, limit: 2 });
      assert.deepEqual(second, [['3', '2'], 4]);
      for (const [q, found] of /** @type {[string, string[]][]} */ ([
        ['#2', ['2']],
        ['ACME/beta', ['4']],
        ['work on #3', ['3']],
        ['nothing', []],
      ])) {
        const matching = await keys({ q });
        assert.deepEqual(matching, [found, found.length], q);
      }
    });

    it('says when older jobs are left out', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo');
      const oldest = await linked(t, project, ['#1']);
      const newest = await linked(t, project, ['#2']);
      /** @param {number} count - Copies of the newest job
       * @param {string} prefix - Sorts them after it
       * @param {string} links - Their issue links
       * @returns {Promise<void>} Settles once the copies are written.
       */
      const copies = (count, prefix, links) =>
        t.store.tx(async () => {
          for (let i = 0; i < count; i++) {
            await t.store.run(
              `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode, priority, rank, state, max_attempts, created_by, created_at, updated_at, issue_links)
               SELECT ?, project_id, title, prompt, kind, provider, mode, priority, rank, state, max_attempts, created_by, created_at, updated_at, ${links} FROM jobs WHERE id = ?`,
              [`${prefix}${String(i).padStart(4, '0')}`, newest.id]
            );
          }
        });
      await copies(998, 'j_x', 'issue_links');
      // A rerun of a job without links stores an empty list.
      await copies(10, 'j_y', `'{"issues":[]}'`);
      const whole = await t.services.issues.tasks({ scope: null });
      assert.equal(whole.truncated, false);
      assert.equal(whole.total, 2);

      await copies(1, 'j_z', 'issue_links');
      const cut = await t.services.issues.tasks({ scope: null });
      assert.equal(cut.truncated, true);
      assert.equal(cut.total, 1, `${oldest.id} is the one left out`);
      assert.equal(cut.tasks[0].jobCount, 1000);
      assert.equal(cut.tasks[0].jobs.length, 5);
    });

    it('keeps to the projects someone may read, of the issue and of the job', async () => {
      await using t = await open(driver);
      const alpha = await repository(t, 'alpha');
      const bravo = await repository(t, 'bravo');
      const own = await linked(t, alpha, ['#1', 'acme/bravo#9']);
      await set(t, own.id, { state: 'succeeded' });
      const foreign = await linked(t, bravo, ['acme/alpha#1', '#2']);
      t.clock.advance(1000);
      const review = await linked(t, alpha, ['#3'], {
        kind: 'review',
        parentId: foreign.id,
      });

      const page = await t.services.issues.tasks({ scope: [alpha.id] });
      assert.deepEqual(
        page.tasks.map(({ key, state, jobs }) => [key, state, jobs[0].id]),
        [
          ['3', 'in-progress', review.id],
          ['1', 'finished', own.id],
        ]
      );
      assert.equal(page.tasks[1].jobCount, 1);
      assert.deepEqual(page.counts, {
        'in-progress': 1,
        'needs-attention': 0,
        finished: 1,
      });
      const none = await t.services.issues.tasks({ scope: [] });
      assert.equal(none.total, 0);
      const all = await t.services.issues.tasks({ scope: null });
      assert.equal(all.total, 4);
    });

    it('knows a queue of 0.3 before the first pass takes it over', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo', queued);
      const { id } = await linked(t, project, ['#1'], { mode: 'rw' });
      await set(t, id, approved);
      const { formerKey, base } = await laneFor(t, project);
      await t.services.kv.set('merge.queue', formerKey, {
        project: project.id,
        name: 'demo',
        base,
        key: formerKey,
        paused: false,
        entries: [{ id, state: 'waiting' }],
      });
      const shown = await outcomes(t);
      assert.deepEqual(shown, { 1: active });

      await moveRepository(t, project);
      const moved = await outcomes(t);
      assert.deepEqual(moved, { 1: waiting });
    });

    for (const { state, checks, pause, expected } of [
      {
        state: 'needs decision',
        checks: ['build'],
        pause: false,
        expected: { ...active, landing: 'moving' },
      },
      {
        state: 'waiting',
        checks: undefined,
        pause: true,
        expected: { ...attention, landing: 'paused' },
      },
    ]) {
      it(`matches adoption for legacy ${state} with checks ${JSON.stringify(checks) ?? 'unset'} and current pause ${pause}`, async () => {
        await using t = await open(driver);
        const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
        const project = await repository(t, 'demo', {
          mergeQueue: { enabled: true, requiredChecks: checks },
        });
        const { id } = await linked(t, project, ['#1'], { mode: 'rw' });
        await set(t, id, approved);
        const { formerKey, key, base } = await laneFor(t, project);
        const { kv, issues } = t.services;
        const legacy = {
          project: project.id,
          name: project.name,
          base,
          key: formerKey,
          paused: false,
          entries: [{ id, state }],
        };
        await kv.set('merge.queue', formerKey, legacy);
        if (pause) {
          await control(
            ctx,
            { action: 'pause', id: project.id },
            'owner',
            true
          );
        }
        const stored = await kv.get('merge.queue', key);
        const before = await issues.tasks({ scope: null });
        const sameLegacy = await kv.get('merge.queue', formerKey);
        const sameCurrent = await kv.get('merge.queue', key);
        assert.deepEqual(sameLegacy, legacy);
        assert.deepEqual(sameCurrent, stored);

        await adoptQueues(ctx, project, base);
        const after = await issues.tasks({ scope: null });
        assert.deepEqual(after.tasks, before.tasks);
        const [task] = before.tasks;
        assert.deepEqual(
          {
            state: task.state,
            landed: task.landed,
            landing: task.jobs[0].landing,
          },
          expected
        );
      });
    }

    it('keeps its queue when a rule changes, and only what landed when the remote does', async () => {
      await using t = await open(driver);
      const project = await repository(t, 'demo', queued);
      const done = await linked(t, project, ['#1'], { mode: 'rw' });
      const stranded = await linked(t, project, ['#2'], { mode: 'rw' });
      for (const { id } of [done, stranded]) {
        await set(t, id, approved);
      }
      await enroll(t, project, [
        { id: done.id, state: 'landed' },
        { id: stranded.id, state: 'waiting' },
      ]);
      const before = await outcomes(t);
      assert.equal(before[2].state, 'in-progress');

      await t.services.projects.update(project.id, {
        providerOverrides: { mergeQueue: { enabled: true, approvalHours: 4 } },
      });
      const kept = await outcomes(t);
      assert.deepEqual(kept, before);

      await moveRepository(t, project);
      const after = await outcomes(t);
      assert.deepEqual(after, { 1: landed, 2: waiting });
    });
  });
}
