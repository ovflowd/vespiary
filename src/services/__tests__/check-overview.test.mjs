/** @import { CheckRun } from '#executor/check-report.mjs' */
/** @import { Job, Project } from '../types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { CheckOverview } from '../check-overview.mjs' */

import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { compactTests } from '#executor/check-report.mjs';
import { overlap } from '#test/overlap.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

const DAY = 86_400_000;
const MINUTE = 60_000;
const unit = ['npm', 'test'];
const queue = { by: 'merge-queue' };
const RED = `1-${'e'.repeat(64)}`;
/** @param {number} n
 * @returns {string} */
const commit = n => n.toString(16).padStart(40, '0');
/** @param {unknown} value
 * @returns {string} */
const idOf = value => hash('sha256', JSON.stringify(value));

/** @param {number} code - How it ended
 * @param {Partial<CheckRun>} [extra]
 * @returns {CheckRun} */
const ran = (code, extra = {}) => ({
  index: 0,
  command: JSON.stringify(unit),
  commandId: idOf(unit),
  durationMs: 1000,
  code,
  reason: 'exit',
  ...extra,
});
/** @param {number[]} failed - Which of three tests
 * @returns {CheckRun['compact']} */
const report = failed =>
  compactTests(
    [0, 1, 2].map(n => ({
      id: idOf(n),
      file: `test/${n}.test.mjs`,
      name: `case ${n}`,
      status: failed.includes(n) ? 'failed' : 'passed',
      ...(failed.includes(n) && { message: 'f'.repeat(64) }),
    }))
  );

for (const driver of DRIVERS) {
  describe(`what people see of the checks (${driver})`, () => {
    /** @type {TestServices} */
    let t;
    /** @type {Project} */
    let project;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      project = await t.services.projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: 'https://github.com/acme/demo.git',
        providerOverrides: { mergeQueue: { checks: [unit] } },
      });
    });
    afterEach(() => t.cleanup());

    /** @typedef {{n:number,result?:string,at?:number,run?:string,test?:string,node?:string,event?:string,branch?:string,landed?:number,took?:number|null,kind?:string,item?:string,failures?:number|null}} Added */
    let added = 0;
    /** One stored row.
     * @param {Added} row - Its commit, and what differs from a pass now */
    const add = async row => {
      const { n, result = 'passed', at = t.clock.now(), test = '' } = row;
      const { run = `run-${added++}`, node = 'n', event = '' } = row;
      const { branch = 'main', landed = 1, took = 1000 } = row;
      const { kind = 'local', item = 'step', failures = null } = row;
      await t.store.run(
        `INSERT INTO check_history(project_id,item,run,test,kind,name,folder,node,sha,branch,event,landed,at,duration_ms,result,failures)
         VALUES(?,?,?,?,?,?,'',?,?,?,?,?,?,?,?,?)`,
        [
          project.id,
          item,
          run,
          test,
          kind,
          test ? `test ${test}` : item,
          node,
          commit(n),
          branch,
          event,
          landed,
          at,
          took,
          result,
          failures,
        ]
      );
    };
    /** @returns {Promise<CheckOverview[]>} */
    const all = () => t.services.checkHistory.overview(project);
    /** @param {string} [name]
     * @returns {Promise<CheckOverview>} */
    const step = async (name = 'step') => {
      const found = await all();
      const one = found.find(item => item.name === name);
      assert.ok(one, name);
      return one;
    };
    /** @returns {Promise<number>} */
    const stored = async () => {
      const [row] = await t.store.all(
        'SELECT COUNT(*) AS n FROM check_history'
      );
      return Number(row.n);
    };
    /** Work of an author that a check fails.
     * @param {CheckRun[]} checkRuns
     * @param {{root?:string}} [more]
     * @returns {Promise<Job>} */
    const failedWork = async (checkRuns, { root } = {}) => {
      const { id } = await t.services.queue.enqueue(
        { project: project.id, title: 'Add a page', prompt: 'edit' },
        { by: 'person:a' }
      );
      if (root) {
        await t.store.run('UPDATE jobs SET review_root=? WHERE id=?', [
          root,
          id,
        ]);
      }
      const job = await t.services.queue.lease({ nodeId: 'node' });
      assert.equal(job?.id, id);
      t.clock.advance(1000);
      return t.services.queue.fail(id, String(job?.leaseToken), {
        error: 'blocked: gate failing',
        retryable: false,
        checkRuns,
      });
    };
    /** A red check of the queue.
     * @param {number} n - Commit
     * @param {object} metadata - What the queue says it is for
     * @param {string} [parentId]
     * @param {CheckRun[]} [checkRuns] - What its node measured
     * @returns {Promise<Job>} */
    const failedCheck = async (n, metadata, parentId, checkRuns = [ran(1)]) => {
      await t.services.queue.enqueue(
        {
          project: project.id,
          parentId,
          title: 'Check',
          prompt: 'checks',
          mode: 'ro',
          baseRef: commit(n),
          metadata: { checks: [unit], ...metadata },
        },
        queue
      );
      const job = await t.services.queue.lease({ nodeId: 'node' });
      assert.ok(job);
      t.clock.advance(1000);
      return t.services.queue.complete(job.id, job.leaseToken, {
        metadata: {
          baseCommit: commit(n),
          checkRuns,
          mergeReport: job.metadata.checks.map(() => RED),
        },
      });
    };

    it('a project whose runs name more jobs than a statement takes values', async () => {
      // SQLite takes 32,766 values: a run of each job, each on its own branch.
      const JOBS = 33_000;
      const PER = 500;
      for (let from = 0; from < JOBS; from += PER) {
        const rows = Array.from({ length: PER }, (_, i) => from + i);
        await t.store.run(
          `INSERT INTO check_history(project_id,item,run,test,kind,name,folder,job_id,node,sha,branch,event,landed,at,duration_ms,result,failures)
           VALUES ${rows.map(() => "(?,'step',?,'','local','step','',?,'n',?,?,'',1,?,1000,'passed',null)").join(',')}`,
          rows.flatMap(n => [
            project.id,
            `run-${n}`,
            `j_${n}`,
            commit(n),
            `branch-${n}`,
            t.clock.now() - n,
          ])
        );
      }
      const seen = await step();
      assert.ok(seen.runs.length > 0);
    });

    it('24 checks of one commit push out no failure, also after a cleanup', async () => {
      const now = t.clock.now();
      const flakes = { result: 'flaky', run: 'flake' };
      await add({ n: 1, at: now - 90 * MINUTE });
      await add({ n: 2, at: now - 80 * MINUTE, result: 'failed' });
      await add({ n: 3, at: now - 70 * MINUTE, ...flakes });
      await add({ n: 4, at: now - 60 * MINUTE });
      await add({ n: 5, at: now - 50 * MINUTE, result: 'flaky' });
      const before = await step();
      assert.deepEqual(before.share, { passed: 2, of: 5 });
      assert.deepEqual(before.labels, ['flaky']);

      for (let n = 0; n < 40; n++) {
        await add({ n: 6, at: now - n * 1000 });
        await add({ n: 6, at: now - n * 1000, result: 'unclear' });
      }
      const seen = await step();
      assert.deepEqual(seen.share, { passed: 3, of: 6 });
      assert.deepEqual([seen.failed, seen.flaky, seen.unclear], [1, 2, 1]);
      assert.deepEqual(seen.labels, ['flaky']);
      assert.equal(seen.runs.filter(run => run.result === 'failed').length, 1);

      const { prune } = t.services.checkHistory;
      const gone = await prune(now - 90 * DAY);
      assert.equal(gone, 74);
      const left = await stored();
      assert.equal(left, 5 + 3 + 3);
      const after = await step();
      assert.deepEqual(after, seen);
      const nothing = await prune(now - 90 * DAY);
      assert.equal(nothing, 0);
    });

    it('reads and keeps the same 24 commits of each branch', async () => {
      const now = t.clock.now();
      for (let n = 0; n < 60; n++) {
        for (const result of ['passed', 'failed']) {
          const branch = n % 2 ? 'main' : 'next';
          const at = now - n * MINUTE;
          const run = `${n}-${result}`;
          await add({ n: n >> 1, at, branch, result, run, failures: 1 });
          await add({ n: n >> 1, at, branch, result, run, test: 'x' });
        }
      }
      const seen = await step();
      assert.deepEqual(seen.share, { passed: 0, of: 48 });
      // Each of these commits is on both branches.
      assert.equal(seen.flaky, 24);
      const { prune, runsOf } = t.services.checkHistory;
      const runs = await runsOf(project.id, 'step');
      assert.equal(runs.length, 96);
      const gone = await prune(now - 90 * DAY);
      assert.equal(gone, 12 * 4);
      const after = await step();
      assert.deepEqual(after, seen);
      const kept = await runsOf(project.id, 'step');
      assert.deepEqual(kept, runs);
    });

    it('a busy branch pushes out no result of another, clear or not', async () => {
      const now = t.clock.now();
      for (let n = 0; n < 24; n++) {
        const bad = [2, 5, 8].includes(n);
        const at = now - DAY - n * MINUTE;
        await add({ n, at, result: bad ? 'failed' : 'passed' });
      }
      await add({ n: 30, at: now - DAY - 30_000, result: 'unclear' });
      // Older than all that is read of its branch.
      await add({ n: 31, at: now - 3 * DAY, result: 'unclear' });
      const before = await step();
      assert.deepEqual(before.share, { passed: 21, of: 24 });
      for (let n = 100; n < 130; n++) {
        await add({ n, branch: 'next', at: now - n });
        await add({ n, branch: 'next', at: now - n, result: 'unclear' });
      }
      const seen = await step();
      assert.deepEqual(
        [seen.share, seen.failed, seen.labels],
        [{ passed: 45, of: 48 }, 3, ['breaks']]
      );
      assert.equal(seen.unclear, 25);
      const { prune } = t.services.checkHistory;
      const gone = await prune(now - 90 * DAY);
      assert.equal(gone, 12);
      const after = await step();
      assert.deepEqual(after, seen);
      const nothing = await prune(now - 90 * DAY);
      assert.equal(nothing, 0);
    });

    it('steps that keep many runs of their commits do not hold up the cleanup', async () => {
      // More steps than one pass looks at, each with all it may keep.
      await t.store.run(
        `INSERT INTO check_history(project_id,item,run,test,kind,name,folder,node,sha,branch,event,landed,at,result)
         WITH RECURSIVE s(v) AS (SELECT 1 UNION ALL SELECT v+1 FROM s WHERE v<210)
         SELECT ?,'step-'||a.v,'run-'||b.v||'-'||c.v,'','local','step','','n','sha-'||c.v||'-'||b.v,'branch-'||c.v,'',1,${t.clock.now()}-b.v,'passed'
         FROM s a CROSS JOIN s b CROSS JOIN s c WHERE b.v<=24 AND c.v<=2`,
        [project.id]
      );
      for (let n = 0; n < 30; n++) {
        await add({ n, item: 'late' });
      }
      const { prune } = t.services.checkHistory;
      const gone = await prune(t.clock.now() - 90 * DAY);
      assert.equal(gone, 6);
    });

    it('says nothing about fewer than five commits but shows their runs', async () => {
      for (const n of [1, 2, 3, 4]) {
        await add({ n, result: 'flaky', took: 400_000 });
      }
      const few = await step();
      assert.deepEqual([few.share, few.labels], [null, []]);
      assert.equal(few.runs.length, 4);
      await add({ n: 5, result: 'flaky', took: 400_000 });
      const five = await step();
      assert.deepEqual(five.share, { passed: 0, of: 5 });
      assert.deepEqual(five.labels, ['flaky', 'slow']);
      assert.equal(five.usualMs, 400_000);
    });

    it('shows what ended without a result as that, never as passed', async () => {
      const now = t.clock.now();
      for (const n of [1, 2, 3, 4, 5]) {
        await add({ n, at: now - n * MINUTE });
      }
      await add({ n: 6, at: now, result: 'unclear' });
      await add({ n: 7, at: now - 90_000, result: 'unclear' });
      const seen = await step();
      assert.deepEqual(seen.share, { passed: 5, of: 5 });
      assert.equal(seen.unclear, 2);
      assert.deepEqual(
        seen.runs.map(run => run.result),
        ['unclear', 'passed', 'unclear', 'passed', 'passed', 'passed', 'passed']
      );
    });

    it('counts what a check stopped in changes, whatever was tried for them', async () => {
      const first = await failedWork([ran(1)]);
      // A fix round of the same work, and the queue's check of its commit.
      const round = await failedWork([ran(1)], { root: first.id });
      await failedCheck(1, { blames: round.id }, round.id);
      const other = await failedWork([ran(1)]);
      // The target, a batch or a proposal is the fault of nobody.
      await failedCheck(2, {}, other.id);
      await failedCheck(3, {});
      // Red on the target too.
      await failedWork([ran(1, { state: 'inherited' })]);

      const seen = await step('npm test');
      assert.equal(seen.stopped, 2);
      assert.deepEqual(
        seen.changes.map(change => [change.jobId, change.title]),
        [
          [other.id, 'Add a page'],
          [first.id, 'Add a page'],
        ]
      );
      // It is no run, and says nothing about the check.
      assert.deepEqual(
        [seen.runs, seen.share, seen.labels, seen.tests, seen.failed],
        [[], null, [], [], 0]
      );
      // A commit that lands takes its failure along: then it is a run.
      const { countWaiting } = t.services.checkHistory;
      await countWaiting(project.id, 'main', [commit(2)]);
      const landed = await step('npm test');
      assert.deepEqual([landed.stopped, landed.runs.length], [2, 1]);
    });

    it('names at most 24 stopped changes and counts them all', async () => {
      for (let n = 0; n < 26; n++) {
        await failedWork([ran(1)]);
      }
      const { stopped, changes } = await step('npm test');
      assert.deepEqual([stopped, changes.length], [26, 24]);
      const [newest, next] = changes;
      assert.ok(newest.at > next.at);
    });

    it('counts no failure of a deleted job as stopped', async () => {
      const first = await failedWork([ran(1)]);
      const round = await failedWork([ran(1)], { root: first.id });
      const checked = await failedCheck(1, { blames: round.id }, round.id);
      const { overview } = t.services.checkHistory;
      const names = async () => {
        const found = await overview(project);
        return found.flatMap(item => [
          item.stopped,
          ...item.changes.map(change => change.jobId),
        ]);
      };
      const before = await names();
      assert.deepEqual(before, [1, first.id]);
      await t.store.run('DELETE FROM jobs WHERE id=?', [first.id]);
      const rounds = await names();
      assert.deepEqual(rounds, [1, round.id], 'a round is still there');
      await t.store.run('DELETE FROM jobs WHERE id=?', [round.id]);
      const check = await t.services.jobs.get(checked.id);
      assert.equal(check.id, checked.id);
      const none = await names();
      assert.deepEqual(none, []);
    });

    it('names no work of another project', async () => {
      const other = await t.services.projects.create({
        name: 'other',
        sourceKind: 'git',
        source: 'https://github.com/acme/other.git',
      });
      const secret = await t.services.queue.enqueue(
        { project: other.id, title: 'Their secret', prompt: 'x' },
        { by: 'person:a' }
      );
      await t.store.run("UPDATE jobs SET state='cancelled' WHERE id=?", [
        secret.id,
      ]);
      const own = await failedWork([ran(1)], { root: secret.id });
      await failedCheck(1, { blames: secret.id }, own.id);
      const seen = await step('npm test');
      assert.equal(seen.stopped, 1);
      assert.deepEqual(
        seen.changes.map(({ jobId, title }) => [jobId, title]),
        [[own.id, 'Add a page']]
      );
    });

    it('stopped changes end after 90 days, and one without a result is none', async () => {
      const work = await failedWork([ran(1)]);
      await t.store.run("UPDATE check_history SET result='unclear'");
      const lost = await all();
      assert.deepEqual(lost, []);
      await t.store.run("UPDATE check_history SET result='failed'");
      t.clock.advance(89 * DAY);
      const seen = await step('npm test');
      assert.deepEqual(
        seen.changes.map(change => change.jobId),
        [work.id]
      );
      t.clock.advance(2 * DAY);
      const old = await all();
      assert.deepEqual(old, []);
    });

    it('explains the failed checks of some jobs, however many came after', async () => {
      const now = t.clock.now();
      for (const n of [1, 2, 3, 4, 5, 6]) {
        const row = { n, at: now - n, run: `known-${n}`, item: idOf(unit) };
        const result = n < 3 ? 'flaky' : 'passed';
        await add({ ...row, result, failures: n < 3 ? 1 : 0 });
        await add({ ...row, result, test: idOf(1), took: null });
        await add({ n, item: 'healthy' });
      }
      const mine = await failedWork([ran(1, { compact: report([1, 2]) })]);
      const checked = await failedCheck(1, { blames: mine.id }, mine.id);
      for (let n = 0; n < 25; n++) {
        await failedWork([ran(1)]);
      }
      const { explain } = t.services.checkHistory;
      const found = await explain(project, [mine.id, checked.id]);
      assert.deepEqual(
        found.checks.map(({ name, labels }) => [name, labels]),
        [[found.checks[0].name, ['flaky']]]
      );
      assert.ok(!('runs' in found.checks[0]));
      assert.deepEqual(
        found.checks[0].tests.map(test => [test.id, test.labels, test.flaky]),
        [[idOf(1), ['flaky'], 2]]
      );
      const check = idOf(unit);
      const tests = [idOf(1), idOf(2)].toSorted();
      assert.deepEqual(
        found.failures.toSorted((a, b) => Number(!a.tests) - Number(!b.tests)),
        [
          { jobId: mine.id, check, tests },
          { jobId: checked.id, check, tests: null },
        ]
      );
      // Another project learns nothing about these jobs.
      const other = await t.services.projects.create({
        name: 'other',
        sourceKind: 'path',
        source: '/srv/other',
      });
      const theirs = await explain(other, [mine.id]);
      assert.deepEqual(theirs, { checks: [], failures: [] });
    });

    it('a check that only a test has a label for is explained too', async () => {
      for (const n of [1, 2, 3, 4, 5]) {
        const row = { n, run: `slow-${n}`, at: t.clock.now() - n };
        await add(row);
        await add({ ...row, test: 'long', took: 40_000 });
        await add({ ...row, test: `once-${n}`, took: 31_000 });
      }
      const { explain } = t.services.checkHistory;
      const { checks } = await explain(project, ['j_none']);
      assert.deepEqual(
        checks.map(check => [check.labels, check.tests.map(test => test.id)]),
        [[[], ['long']]]
      );
    });

    it('a commit has the place of its newest run', async () => {
      const now = t.clock.now();
      await add({ n: 99, at: now - 100 * MINUTE, result: 'failed' });
      for (let n = 0; n < 24; n++) {
        await add({ n, at: now - (n + 1) * MINUTE });
      }
      const before = await step();
      assert.equal(before.failed, 0);
      // It is still the newest code: a nightly run looked at it again.
      await add({ n: 99, at: now, result: 'failed', event: 'schedule' });
      const after = await step();
      assert.deepEqual([after.failed, after.share?.of], [1, 24]);
    });

    it('keeps three runs that ended alike of each node and event', async () => {
      const now = t.clock.now();
      for (const node of ['one', 'two']) {
        for (const event of ['push', 'schedule']) {
          for (let n = 0; n < 5; n++) {
            const run = `${node}-${event}-${n}`;
            await add({ n: 1, node, event, run, at: now - n });
          }
        }
      }
      const { prune, runsOf } = t.services.checkHistory;
      const read = await runsOf(project.id, 'step');
      const sorts = Map.groupBy(read, run => `${run.node} ${run.event}`);
      assert.deepEqual(
        [...sorts.values()].map(own => own.length),
        [3, 3, 3, 3]
      );
      const gone = await prune(now - 90 * DAY);
      assert.equal(gone, 8);
    });

    it('says how long it takes when it passes', async () => {
      const now = t.clock.now();
      for (let n = 0; n < 23; n++) {
        const fails = n % 2 === 0;
        await add({
          n,
          at: now - n * MINUTE,
          result: fails ? 'failed' : 'passed',
          took: fails ? 10_000 : (20 + n) * MINUTE,
        });
      }
      const seen = await step();
      assert.equal(seen.usualMs, 31 * MINUTE);
      assert.ok(seen.labels.includes('slow'));
      for (const n of [1, 2, 3, 4, 5]) {
        await add({ n, item: 'red', result: 'failed', took: n * 1000 });
        await add({ n, item: 'exact', took: 5 * MINUTE });
        await add({ n, item: 'over', took: 5 * MINUTE + 1 });
      }
      const red = await step('red');
      assert.equal(red.usualMs, 3000, 'nothing passed');
      const exact = await step('exact');
      assert.deepEqual(exact.labels, []);
      const over = await step('over');
      assert.deepEqual(over.labels, ['slow']);
    });

    it('a check whose newest commits have no result needs a look', async () => {
      const now = t.clock.now();
      for (let n = 0; n < 6; n++) {
        await add({ n, item: 'a healthy', at: now - n });
        await add({ n, item: 'z lost', at: now - (n + 10) * MINUTE });
      }
      for (const n of [10, 11]) {
        await add({ n, item: 'z lost', result: 'unclear', at: now - n });
      }
      const two = await step('z lost');
      assert.deepEqual([two.silent, two.unclear], [[], 2]);
      await add({ n: 12, item: 'z lost', result: 'unclear', at: now });
      await add({ n: 12, item: 'z lost', result: 'unclear', at: now - 1 });
      const [first] = await all();
      assert.deepEqual(
        [first.name, first.silent, first.unclear, first.labels],
        ['z lost', [{ branch: null, commits: 3 }], 3, []]
      );
      await add({ n: 13, item: 'z lost', at: now + 1 });
      const again = await step('z lost');
      assert.deepEqual([again.silent, again.unclear], [[], 3]);
    });

    it('sees a check that hangs on one branch only', async () => {
      const now = t.clock.now();
      for (let n = 0; n < 10; n++) {
        const at = now - n * MINUTE;
        await add({ n, item: 'a healthy', at });
        await add({ n, item: 'z lost', at, result: 'unclear' });
        await add({ n, item: 'z lost', at: at + 1, branch: 'next' });
      }
      const [first] = await all();
      assert.deepEqual(
        [first.name, first.silent],
        ['z lost', [{ branch: 'main', commits: 10 }]]
      );
    });

    it('names no failed test if it does not know all of them', async () => {
      const { explain } = t.services.checkHistory;
      const checks = Array.from({ length: 12 }, (_, n) => ['test', `${n}`]);
      const work = await failedWork([ran(1, { compact: report([1, 2]) })]);
      const compact = compactTests(
        Array.from({ length: 20 }, (_, n) => ({
          id: idOf(n),
          file: 'a.test.mjs',
          name: `case ${n}`,
          status: 'failed',
          message: 'f'.repeat(64),
        }))
      );
      const checkRuns = checks.map((argv, index) => ({
        ...ran(1, { compact }),
        index,
        commandId: idOf(argv),
      }));
      const metadata = { checks, blames: work.id };
      const many = await failedCheck(1, metadata, work.id, checkRuns);
      const { failures } = await explain(project, [many.id, work.id]);
      const own = failures.filter(({ jobId }) => jobId === many.id);
      // 200 of a job are stored.
      assert.deepEqual(own.map(({ tests }) => tests?.length).toSorted(), [
        0,
        0,
        ...Array(10).fill(20),
      ]);
      const [few] = failures.filter(({ jobId }) => jobId === work.id);
      assert.deepEqual(few.tests, [idOf(1), idOf(2)].toSorted());
      // And 20 of one check.
      const long = compactTests(
        Array.from({ length: 21 }, (_, n) => ({
          id: idOf(n),
          file: 'a.test.mjs',
          name: `case ${n}`,
          status: 'failed',
          message: 'f'.repeat(64),
        }))
      );
      const more = await failedWork([ran(1, { compact: long })]);
      const { failures: cut } = await explain(project, [more.id]);
      assert.deepEqual(
        cut.map(({ tests }) => tests),
        [[]]
      );
      const unnamed = await failedCheck(2, { blames: work.id }, work.id);
      const { failures: none } = await explain(project, [unnamed.id]);
      assert.deepEqual(
        none.map(({ tests }) => tests),
        [null]
      );
    });

    it('believes that the target has a failure only by its own result', async () => {
      const work = await failedWork([ran(1)]);
      await t.store.run('DELETE FROM check_history');
      const inherited = ran(1, { state: 'inherited', compact: report([1]) });
      /** @param {CheckRun['compact']} compact
       * @returns {object} */
      const than = compact => ({
        comparison: { targetRuns: [ran(1, { state: 'target', compact })] },
      });
      /** @param {object} metadata @param {CheckRun[]} runs
       * @returns {Promise<number>} Failures that are kept */
      const kept = async (metadata, runs) => {
        await t.store.run('DELETE FROM check_history');
        const blames = work.id;
        await failedCheck(1, { blames, ...metadata }, work.id, runs);
        const rows = await t.store.all(
          "SELECT run FROM check_history WHERE test='' AND result='failed'"
        );
        return rows.length;
      };
      const same = await kept(than(report([1])), [inherited]);
      assert.equal(same, 0);
      const unmarked = ran(1, { compact: report([1]) });
      const silent = await kept(than(report([1])), [unmarked]);
      assert.equal(silent, 0, 'the mark is not needed');
      const word = await kept({}, [inherited]);
      assert.equal(word, 1, 'only the word of the node');
      const green = await kept(than(report([])), [inherited]);
      assert.equal(green, 1);
      const other = await kept(than(report([2])), [inherited]);
      assert.equal(other, 1);
      const unnamed = await kept(than(undefined), [inherited]);
      assert.equal(unnamed, 1);
      // The same command twice, and one of them fails for real.
      const twice = {
        checks: [unit, unit],
        comparison: {
          targetRuns: [0, 1].map(index =>
            ran(1, { index, state: 'target', compact: report([1]) })
          ),
        },
      };
      const second = ran(1, { index: 1, compact: report([1, 2]) });
      const real = await kept(twice, [inherited, second]);
      assert.equal(real, 1);
      const both = await kept(twice, [inherited, { ...inherited, index: 1 }]);
      assert.equal(both, 0);
      // A failure that the target has hides nothing that ended without a word.
      const lost = ran(1, { index: 1, code: 137 });
      const beside = await kept(twice, [inherited, lost]);
      assert.equal(beside, 1);
    });

    it('shows ten tests, those with a label and the worst first', async () => {
      for (const n of [1, 2, 3, 4, 5]) {
        const run = `many-${n}`;
        const at = t.clock.now() - n;
        await add({ n, run, at, failures: 0 });
        await add({ n, run, at, test: 'slow', took: 31_000 });
      }
      for (let i = 0; i < 12; i++) {
        const row = { n: 6 + i, run: `red-${i}`, at: t.clock.now() - 10 - i };
        await add({ ...row, result: 'failed' });
        for (let k = i; k < 12; k++) {
          await add({ ...row, result: 'failed', test: `t${k}`, took: null });
        }
      }
      const { tests } = await step();
      assert.equal(tests.length, 10);
      assert.deepEqual(
        tests.map(test => test.id),
        ['slow', ...Array.from({ length: 9 }, (_, i) => `t${11 - i}`)]
      );
    });

    it('links runs only to jobs that exist, and to GitHub only there', async () => {
      const work = await t.services.queue.enqueue(
        { project: project.id, title: 'x', prompt: 'x' },
        queue
      );
      await add({ n: 1, run: 'gone', at: 5 });
      await add({ n: 2, run: 'here', at: 4 });
      await t.store.run(
        "UPDATE check_history SET job_id=CASE WHEN run='here' THEN ? ELSE 'j_gone' END,at=at+?",
        [work.id, t.clock.now() - 10]
      );
      const seen = await step();
      assert.deepEqual(
        seen.runs.map(run => run.jobId),
        [null, work.id]
      );
      const hosted = { item: 'ci / test', kind: 'github', node: '' };
      await add({ n: 1, ...hosted, run: '7.1', event: 'push' });
      const github = await step('ci / test');
      assert.match(String(github.runs[0].url), /github\.com.*\/7$/);
      const [elsewhere] = await t.services.checkHistory.overview({
        ...project,
        source: 'https://gitlab.com/acme/demo.git',
      });
      assert.equal(elsewhere.runs[0].url, null);
    });

    if (driver === 'postgres') {
      it('a settlement waits for a change of the repository, and then writes nothing', async () => {
        await t.services.queue.enqueue(
          { project: project.id, title: 'x', prompt: 'x' },
          { by: 'person:a' }
        );
        const job = await t.services.queue.lease({ nodeId: 'node' });
        assert.ok(job);
        const outcome = await overlap(
          t,
          () =>
            t.services.projects.update(project.id, {
              source: 'https://github.com/acme/new.git',
            }),
          () =>
            t.services.queue.fail(job.id, job.leaseToken, {
              error: 'red',
              retryable: false,
              checkRuns: [ran(1)],
            })
        );
        assert.equal(outcome.status, 'fulfilled', outcome.reason);
        const none = await stored();
        assert.equal(none, 0);
      });
    }

    it('a check of the repository before writes nothing', async () => {
      const { queue: jobs, projects, checkHistory } = t.services;
      const begin = async (/** @type {object} */ more, by = queue) => {
        const { id } = await jobs.enqueue(
          { project: project.id, title: 'x', prompt: 'x', ...more },
          by
        );
        const job = await jobs.lease({ nodeId: 'node' });
        assert.equal(job?.id, id);
        await jobs.markRunning(id, String(job?.leaseToken));
        return /** @type {Job & {leaseToken:string}} */ (job);
      };
      const check = {
        mode: 'ro',
        baseRef: commit(1),
        metadata: { checks: [unit] },
      };
      const own = await begin({}, { by: 'person:a' });
      const red = await begin(check);
      const good = await begin(check);
      const lost = await begin(check);
      t.clock.advance(1000);
      await projects.update(project.id, {
        source: 'https://github.com/acme/new.git',
      });
      t.clock.advance(1000);

      await jobs.fail(own.id, own.leaseToken, {
        error: 'red',
        retryable: false,
        checkRuns: [ran(1)],
      });
      await jobs.fail(red.id, red.leaseToken, {
        error: 'red',
        retryable: false,
        checkRuns: [ran(1)],
      });
      const done = await jobs.complete(good.id, good.leaseToken, {
        metadata: {
          baseCommit: commit(1),
          checkRuns: [ran(0)],
          mergeReport: ['ok'],
        },
      });
      await checkHistory.countLanded(done, 'main', [commit(1)]);
      t.clock.advance(3_600_000);
      const { parked, requeued } = await jobs.reclaimExpired();
      assert.deepEqual([...parked, ...requeued], [lost.id]);
      await t.store.run("UPDATE jobs SET state='cancelled' WHERE id=?", [
        lost.id,
      ]);
      const none = await stored();
      assert.equal(none, 0);

      // Work of the new one counts.
      await failedWork([ran(1)]);
      const [seen] = await all();
      assert.equal(seen.stopped, 1);
      // So does what comes after an edit that keeps the repository.
      await projects.update(project.id, {
        source: 'git@github.com:acme/new.git',
      });
      const again = await all();
      assert.equal(again[0].stopped, 1);
    });

    it('says which results only a satellite saw, and links those of GitHub', async () => {
      const node = async (
        /** @type {string} */ id,
        /** @type {string} */ role
      ) =>
        t.store.run(
          "INSERT INTO nodes(id,name,role,version,started_at,last_seen_at) VALUES(?,?,?,'0.3.0',1,1)",
          [id, id, role]
        );
      await node('far', 'satellite');
      await node('here', 'member');
      const now = t.clock.now();
      await add({ n: 1, node: 'far', at: now });
      await add({ n: 2, node: 'here', at: now - 1 });
      const hosted = { item: 'build / test', kind: 'github', node: '' };
      await add({ n: 1, ...hosted, run: '7001.1767000000000', event: 'push' });
      const local = await step();
      assert.deepEqual(
        local.runs.map(run => [run.satellite, run.url]),
        [
          [true, null],
          [false, null],
        ]
      );
      const github = await step('build / test');
      assert.deepEqual(
        github.runs.map(run => [run.satellite, run.url]),
        [[false, 'https://github.com/acme/demo/actions/runs/7001']]
      );
    });

    it('puts what needs a look first', async () => {
      for (const n of [1, 2, 3, 4, 5]) {
        await add({ n, item: 'a healthy' });
        await add({ n, item: 'z slow', took: 400_000 });
      }
      await add({ n: 1, item: 'b new' });
      const found = await all();
      assert.deepEqual(
        found.map(item => item.name),
        ['z slow', 'a healthy', 'b new']
      );
    });
  });
}
