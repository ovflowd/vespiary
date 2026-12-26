import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { branchOutcome } from '../job-model.mjs';

/** @import { JobQuery } from '../types.d.ts' */

it('recognizes earlier local commits without flagging unchanged jobs or file snapshots', () => {
  const old = {
    commit: 'a'.repeat(40),
    commits: 1,
    pushed: false,
    gitError: null,
  };
  assert.equal(branchOutcome(old).pushSkipped, 'project-disabled');
  assert.equal(branchOutcome({ ...old, commits: 0 }).pushSkipped, null);
  assert.equal(branchOutcome({ ...old, sourceWrite: null }).pushSkipped, null);
  assert.equal(
    branchOutcome({ ...old, gitError: 'rejected' }).pushSkipped,
    null
  );
});

for (const driver of DRIVERS) {
  describe(`jobs service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('reads stored JSON null as empty job metadata', async () => {
      const project = await createProject(t.services);
      const { id } = await t.services.queue.enqueue(
        { project: project.name, title: 'a', prompt: 'p' },
        { by: 'a' }
      );
      await t.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
        'null',
        id,
      ]);
      const job = await t.services.jobs.get(id);
      assert.deepEqual(job.metadata, {});
    });

    it('shows no text for a review that has not succeeded', async () => {
      const project = await createProject(t.services);
      const job = await t.services.queue.enqueue(
        {
          project: project.name,
          title: 'a',
          prompt: 'p',
          kind: 'review',
          mode: 'ro',
        },
        { by: 'a' }
      );
      const missing = await t.services.jobs.readResult(job.id);
      assert.equal(missing, null);
      const files = t.services.jobs.files(job.id);
      await mkdir(files.dir, { recursive: true });
      // Not written by the daemon.
      await writeFile(files.result, 'Nothing to fix.\n');
      const result = await t.services.jobs.readResult(job.id);
      assert.equal(result, 'This review has no valid result.');
    });

    it('says that a job ran the shorter list, and only by its own evidence', async () => {
      const project = await createProject(t.services);
      /**
       * @param {string} [gateChecks] - The list that the executor ran
       * @returns {Promise<string | null>}
       */
      const finished = async gateChecks => {
        await t.services.queue.enqueue(
          {
            project: project.name,
            title: 'a',
            prompt: 'p',
            metadata: { gateChecks: 'claimed' },
          },
          { by: 'a' }
        );
        const job = await t.services.queue.lease({ nodeId: 'n' });
        assert.ok(job);
        await t.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
          JSON.stringify({ ...job.metadata, gateChecks: 'claimed' }),
          job.id,
        ]);
        const done = await t.services.queue.complete(job.id, job.leaseToken, {
          resultText: 'Done.',
          metadata: { gatePassed: true, ...(gateChecks && { gateChecks }) },
        });
        assert.equal(done.metadata.gateChecks, gateChecks);
        return t.services.jobs.readResult(job.id);
      };
      const shorter = await finished('jobChecks');
      assert.match(
        shorter ?? '',
        /^Vespiary ran only the shorter list.*mergeQueue\.jobChecks.*\n\nDone\.$/s
      );
      // The queue can be off, or without checks, when somebody reads this.
      assert.doesNotMatch(shorter ?? '', /before it lands/);
      // A node from before the shorter list says nothing and ran all of them.
      for (const list of ['checks', undefined]) {
        const text = await finished(list);
        assert.equal(text, 'Done.');
      }
    });

    it('drops what the caller of a job says about its checks', async () => {
      const project = await createProject(t.services);
      const { id, metadata } = await t.services.queue.enqueue(
        {
          project: project.name,
          title: 'a',
          prompt: 'p',
          metadata: { gateChecks: 'jobChecks' },
        },
        { by: 'a' }
      );
      assert.equal(metadata.gateChecks, undefined);
      const job = await t.services.queue.lease({ nodeId: 'n' });
      assert.equal(job?.id, id);
      await t.services.queue.fail(id, job.leaseToken, {
        error: 'boom',
        retryable: false,
      });
      const failed = await t.services.jobs.get(id);
      assert.equal(failed.state, 'failed');
      assert.equal(failed.metadata.gateChecks, undefined);
    });

    it('knows the pull requests of a branch, also after the job is gone', async () => {
      const project = await createProject(t.services);
      const { jobs, kv, queue } = t.services;
      const branch = 'vespiary/work';
      await queue.enqueue(
        { project: project.name, title: 'a', prompt: 'p', branch },
        { by: 'a' }
      );
      const known = () => jobs.hasPull(project.id, ['vespiary/x', branch]);
      const before = await known();
      assert.equal(before, false);
      const job = await queue.lease({ nodeId: 'n' });
      assert.ok(job);
      await queue.complete(job.id, job.leaseToken, {
        metadata: { pullRequest: { number: 7, state: 'closed' } },
      });
      const delivered = await known();
      assert.equal(delivered, true);
      const elsewhere = await jobs.hasPull('p_other', [branch]);
      assert.equal(elsewhere, false);
      await jobs.removeOne(job.id, { by: 'a' });
      const deleted = await known();
      assert.equal(deleted, false);
      await kv.set('git-pulls', job.id, { project: project.id, branch });
      const recorded = await known();
      assert.equal(recorded, true);
      const sameName = await jobs.hasPull('p_other', [branch]);
      assert.equal(sameName, false);
      const none = await jobs.hasPull(project.id, []);
      assert.equal(none, false);
    });

    it('reads files, records progress and acks finished jobs', async () => {
      const project = await createProject(t.services);
      const job = await t.services.queue.enqueue(
        { project: project.name, title: 'a', prompt: 'p' },
        { by: 'a' }
      );
      const labels = await t.services.jobs.mergeLabels([job.id, 'missing']);
      assert.equal(labels.size, 1);
      assert.partialDeepStrictEqual(labels.get(job.id), {
        title: 'a',
        state: 'queued',
        startedAt: null,
        error: null,
      });
      const files = t.services.jobs.files(job.id);
      await mkdir(files.dir, { recursive: true });
      await writeFile(files.output, '{"type":"text"}\n{"type":"usage"}\n');
      await writeFile(files.stderr, 'warn\n');
      await writeFile(files.setup, '[vespiary] setup: npm ci\n');
      await writeFile(files.result, '# Done\n');
      const output = await t.services.jobs.readOutput(job.id, { tail: 1 });
      assert.equal(output.text, '{"type":"usage"}\n');
      const log = await t.services.jobs.readFile(job.id, 'log');
      assert.equal(log.text, 'warn\n');
      const setup = await t.services.jobs.readFile(job.id, 'setup');
      assert.equal(setup.text, '[vespiary] setup: npm ci\n');
      const result = await t.services.jobs.readResult(job.id);
      assert.equal(result, '# Done\n');
      await assert.rejects(t.services.jobs.readResult('j_missing'), {
        code: 'E_NOT_FOUND',
      });

      await t.services.jobs.progress(
        job.id,
        '  step 1\n of 3 Bearer dummy123 ',
        {
          by: 'agent',
        }
      );
      const [progress] = t.eventsOf('job.progress');
      assert.equal(progress?.data.text, 'step 1 of 3 Bearer [redacted]');
      for (const type of ['alert', 'job.failed']) {
        const event = await t.services.eventsLog.append(type, {
          data: { text: 'Bearer dummy123', error: 'Bearer dummy123' },
        });
        assert.doesNotMatch(JSON.stringify(event), /dummy123/);
      }
      const rows = await t.store.all('SELECT data FROM events');
      assert.doesNotMatch(JSON.stringify(rows), /dummy123/);

      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      await t.services.queue.complete(job.id, String(leased?.leaseToken), {});
      const unacked = await t.services.jobs.unacked();
      assert.deepEqual(
        unacked.map(item => item.id),
        [job.id]
      );
      const acked = await t.services.jobs.ack([job.id, job.id], { by: 'orch' });
      assert.deepEqual(acked, { acked: [job.id] });
      const none = await t.services.jobs.unacked();
      assert.equal(none.length, 0);
      const counts = await t.services.jobs.counts();
      assert.equal(counts.succeeded, 1);
      assert.equal(counts.queued, 0);
      const listed = await t.services.jobs.list({
        state: 'succeeded',
        project: project.name,
      });
      assert.equal(listed.length, 1);
    });

    /**
     * Queues jobs and finishes them in a state, oldest first.
     *
     * @param {string} projectName - The project
     * @param {string} state - The state they end in
     * @param {number} n - How many
     * @returns {Promise<string[]>} Their ids
     */
    const finished = async (projectName, state, n) => {
      const ids = [];
      for (let index = 0; index < n; index++) {
        const job = await t.services.queue.enqueue(
          { project: projectName, title: `${state} ${index}`, prompt: 'p' },
          { by: 'a' }
        );
        await t.store.run('UPDATE jobs SET state = ? WHERE id = ?', [
          state,
          job.id,
        ]);
        ids.push(job.id);
      }
      return ids;
    };

    it('pages through finished jobs with before and after cursors', async () => {
      const project = await createProject(t.services);
      const ids = await finished(project.name, 'succeeded', 5);
      await finished(project.name, 'failed', 1);
      const newest = ids.toReversed();
      /** @type {JobQuery} */
      const query = { state: 'succeeded', project: project.name, limit: 2 };

      const first = await t.services.jobs.page(query);
      assert.deepEqual(
        first.jobs.map(job => job.id),
        newest.slice(0, 2)
      );
      assert.equal(first.total, 5);
      assert.equal(first.offset, 0);

      const second = await t.services.jobs.page({
        ...query,
        before: first.jobs.at(-1)?.id,
      });
      assert.deepEqual(
        second.jobs.map(job => job.id),
        newest.slice(2, 4)
      );
      assert.equal(second.offset, 2);
      const numbered = await t.services.jobs.page({ ...query, offset: 2 });
      assert.deepEqual(numbered, second);

      const back = await t.services.jobs.page({
        ...query,
        after: second.jobs[0]?.id,
      });
      assert.deepEqual(
        back.jobs.map(job => job.id),
        newest.slice(0, 2),
        'after pages back to the newer jobs, still newest first'
      );
      assert.equal(back.offset, 0);

      const past = await t.services.jobs.page({ ...query, before: ids[0] });
      assert.deepEqual(past.jobs, []);
      assert.equal(past.offset, 5);
      const none = await t.services.jobs.count({ state: [] });
      assert.equal(none, 0);
    });

    it('searches title, prompt, id and branch, ignoring case of any letter and LIKE wildcards', async () => {
      const project = await createProject(t.services);
      const other = await createProject(t.services, 'other');
      /**
       * Queues a job and finishes it.
       *
       * @param {{ title: string, prompt?: string, branch?: string }} input -
       * The job
       * @returns {Promise<string>} Its id
       */
      const add = async input => {
        const job = await t.services.queue.enqueue(
          { project: project.name, prompt: 'p', ...input },
          { by: 'a' }
        );
        await t.store.run('UPDATE jobs SET state = ? WHERE id = ?', [
          'succeeded',
          job.id,
        ]);

        return job.id;
      };
      const deploy = await add({ title: 'Deploy the Site' });
      const prompted = await add({ title: 'x', prompt: 'please DEPLOY it' });
      const branched = await add({ title: 'y', branch: 'feat/deploy-fix' });
      const percent = await add({ title: '100% done' });
      const underscore = await add({ title: 'snake_case' });
      const accented = await add({ title: 'Über café' });
      await add({ title: '100 done', prompt: 'snakeXcase' });
      await t.services.queue.enqueue(
        { project: other.name, title: 'deploy elsewhere', prompt: 'p' },
        { by: 'a' }
      );
      /**
       * The ids of the finished jobs of the project matching a search.
       *
       * @param {JobQuery} query - The search and more filters
       * @returns {Promise<string[]>} Their ids, oldest first
       */
      const ids = async query => {
        const listed = await t.services.jobs.list({
          state: 'succeeded',
          project: project.name,
          ...query,
        });

        return listed.map(job => job.id).toSorted();
      };

      /** @type {[string, string[]][]} */
      const cases = [
        ['deploy', [deploy, prompted, branched]],
        ['  DePlOy  ', [deploy, prompted, branched]],
        ['%', [percent]],
        ['e_c', [underscore]],
        [deploy.toUpperCase(), [deploy]],
        ['über', [accented]],
        ['CAFÉ', [accented]],
        ['nothing like it', []],
      ];
      for (const [q, expected] of cases) {
        const found = await ids({ q });
        assert.deepEqual(found, expected.toSorted(), q);
      }
      const blank = await ids({ q: '   ' });
      assert.equal(blank.length, 7);

      const first = await t.services.jobs.page({
        state: 'succeeded',
        q: 'deploy',
        limit: 2,
      });
      assert.equal(first.total, 3);
      const next = await t.services.jobs.page({
        state: 'succeeded',
        q: 'deploy',
        limit: 2,
        before: first.jobs.at(-1)?.id,
      });
      assert.deepEqual(
        next.jobs.map(job => job.id),
        [deploy]
      );
      assert.equal(next.offset, 2);
      const scoped = await t.services.jobs.list({
        q: 'deploy',
        projectIds: [other.id],
      });
      assert.deepEqual(
        scoped.map(job => job.title),
        ['deploy elsewhere']
      );
    });

    it('deletes finished jobs with their results and samples, never queued ones', async () => {
      const project = await createProject(t.services);
      const other = await createProject(t.services, 'other');
      const [done, gone] = await finished(project.name, 'succeeded', 2);
      const [failed] = await finished(project.name, 'failed', 1);
      const [elsewhere] = await finished(other.name, 'cancelled', 1);
      const queued = await t.services.queue.enqueue(
        { project: project.name, title: 'waiting', prompt: 'p' },
        { by: 'a' }
      );
      const [parked] = await finished(project.name, 'parked', 1);
      await t.store.run(
        'INSERT INTO job_results (job_id, text, at) VALUES (?, ?, ?)',
        [String(done), 'result', 1]
      );
      await t.services.samples.record({
        subjectKind: 'job',
        subjectId: String(done),
        nodeId: 'n1',
        cpuPct: 1,
      });

      const one = await t.services.jobs.removeOne(String(done), { by: 'h' });
      assert.deepEqual(one, { deleted: 1, ids: [done] });
      await assert.rejects(t.services.jobs.get(String(done)), {
        code: 'E_NOT_FOUND',
      });
      const result = await t.store.get(
        'SELECT COUNT(*) AS n FROM job_results WHERE job_id = ?',
        [String(done)]
      );
      assert.equal(Number(result?.n), 0);
      const samples = await t.services.samples.list({
        subjectKind: 'job',
        subjectId: String(done),
      });
      assert.equal(samples.length, 0);
      assert.equal(t.eventsOf('job.updated').at(-1)?.data.deleted, 1);

      await assert.rejects(t.services.jobs.removeOne(queued.id, { by: 'h' }), {
        code: 'E_CONFLICT',
      });
      await assert.rejects(
        t.services.jobs.removeOne(String(parked), { by: 'h' }),
        { code: 'E_CONFLICT' }
      );
      await assert.rejects(
        t.services.jobs.removeOne('j_missing', { by: 'h' }),
        {
          code: 'E_NOT_FOUND',
        }
      );

      const picked = await t.services.jobs.remove(
        { ids: [String(gone), queued.id] },
        { by: 'h' }
      );
      assert.deepEqual(picked.ids, [gone], 'a queued job is never deleted');

      const matching = await t.services.jobs.remove(
        { all: true, project: project.name },
        { by: 'h' }
      );
      assert.deepEqual(matching.ids, [failed]);
      const left = await t.services.jobs.list({});
      assert.deepEqual(
        left.map(job => job.id).toSorted(),
        [elsewhere, queued.id, parked].toSorted()
      );
      await assert.rejects(
        t.services.jobs.remove(
          { all: true, state: /** @type {any} */ ('queued') },
          { by: 'h' }
        ),
        { code: 'E_INVALID' }
      );
      const nothing = await t.services.jobs.remove(
        { all: true, state: 'failed' },
        { by: 'h' }
      );
      assert.deepEqual(nothing, { deleted: 0, ids: [] });
    });
  });
}
