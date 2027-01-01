/** @import { CheckRun } from '#executor/check-report.mjs' */
/** @import { Job, Project } from '../types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { pino } from 'pino';

import { createSecrets } from '#core/secrets.mjs';
import { compactTests } from '#executor/check-report.mjs';
import { countChecks } from '#git/queue/check-jobs.mjs';
import { pruneTables } from '#janitor/tables.mjs';
import { byHashJoin } from '#services/check-runs.mjs';
import { createServices } from '#services/index.mjs';
import { migrate } from '#store/migrate.mjs';
import { overlap } from '#test/overlap.mjs';
import {
  createProject,
  createTestServices,
  TEST_KEY,
} from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { rowsOf, saveResults } from '../check-rows.mjs';

const DAY = 86_400_000;
const lint = ['npm', 'run', 'lint'];
const unit = ['npm', 'test'];
const queue = { by: 'merge-queue' };
/** @param {string} letter
 * @returns {string} */
const commit = letter => letter.repeat(40);
/** @param {string[]} argv
 * @returns {string} */
const idOf = argv => hash('sha256', JSON.stringify(argv));
/** @param {number} n
 * @returns {string} */
const testId = n => hash('sha256', `test ${n}`);

/** @param {number} count - Tests
 * @param {(n:number)=>boolean} [fails] - Which of them fail
 * @returns {CheckRun['compact']} */
const report = (count, fails = () => false) =>
  compactTests(
    Array.from({ length: count }, (_, n) => ({
      id: testId(n),
      file: `test/part/${n}.test.mjs`,
      name: `case ${n}`,
      status: /** @type {'failed'|'passed'} */ (fails(n) ? 'failed' : 'passed'),
      ...(fails(n) && { message: 'f'.repeat(64) }),
    }))
  );

/** @param {number} index - Which check
 * @param {Partial<CheckRun>} [extra] - What differs from a pass
 * @returns {CheckRun} */
const ran = (index, extra = {}) => {
  const argv = [lint, unit][index] ?? ['unknown'];
  return {
    index,
    command: JSON.stringify(argv),
    commandId: idOf(argv),
    durationMs: 1000,
    code: 0,
    reason: 'exit',
    ...extra,
  };
};
/** What an honest node says beside its measurements, by which the queue decides.
 * @param {string[][]} checks - What it ran
 * @param {CheckRun[]} runs - What it measured
 * @returns {string[]} */
const verdictsOf = (checks, runs) =>
  checks.map((_, index) => {
    const last = Array.isArray(runs)
      ? runs.findLast(run => run.index === index)
      : undefined;
    return last?.code ? `${last.code}-${'e'.repeat(64)}` : 'ok';
  });
/** @param {number} failed - Tests that failed, beside a slow one
 * @returns {NonNullable<CheckRun['seen']>} What a runner printed */
const printed = failed => ({
  format: 'node',
  ran: 30,
  failed,
  flaky: 0,
  tests: [
    ...Array.from({ length: failed }, (_, n) => ({
      id: testId(n),
      file: `test/${n}.test.mjs`,
      name: `case ${n}`,
      result: /** @type {const} */ ('failed'),
    })),
    {
      id: testId(99),
      file: '',
      name: 'slow',
      result: /** @type {const} */ ('passed'),
      durationMs: 40_000,
    },
  ],
});
const red = ran(1, { code: 1, compact: report(3, n => n === 1) });

for (const driver of DRIVERS) {
  describe(`history of checks (${driver})`, () => {
    /** @type {TestServices} */
    let t;
    /** @type {Project} */
    let project;
    /** @type {string[]} */
    let lines;

    /** @param {{migrate?:boolean}} [options] - `migrate: false` for a schema of
     * its own, which is dropped and not used again */
    const start = async (options = {}) => {
      lines = [];
      const log = pino({ level: 'warn' }, { write: line => lines.push(line) });
      t = await createTestServices({ driver, log, ...options });
      if (options.migrate === false) {
        await migrate(t.store);
      }
      project = await createProject(t.services);
      await t.services.projects.update(project.id, {
        providerOverrides: { mergeQueue: { checks: [lint, unit] } },
      });
    };
    beforeEach(() => start());
    afterEach(() => t.cleanup());

    /** @param {string} [where]
     * @returns {Promise<any[]>} What is clear */
    const rows = (where = '1=1') =>
      t.store.all(
        `SELECT * FROM check_history WHERE ${where} AND result<>'unclear' ORDER BY item,run,test`
      );
    /** @returns {Promise<string[]>} What is not, as `name landed node` */
    const unclear = async () => {
      const found = await t.store.all(
        "SELECT * FROM check_history WHERE result='unclear' ORDER BY name,at,run"
      );
      for (const row of found) {
        assert.deepEqual(
          [row.test, row.duration_ms, row.failures],
          ['', null, null]
        );
      }
      return found.map(row => `${row.name} ${row.landed} ${row.node}`);
    };
    /** @returns {Promise<Job & {leaseToken:string}>} */
    const lease = async () => {
      const job = await t.services.queue.lease({ nodeId: 'node' });
      assert.ok(job);
      return job;
    };
    /** An author's job that holds its lease.
     * @returns {ReturnType<typeof lease>} */
    const work = async () => {
      await t.services.queue.enqueue(
        { project: project.id, title: 'work', prompt: 'edit' },
        { by: 'person:a' }
      );
      return lease();
    };
    /** A check job of the queue, finished on its commit.
     * @param {string} sha - What the queue asked for
     * @param {CheckRun[]} checkRuns - What the node says
     * @param {{baseCommit?:string,metadata?:object}} [more] - What it says it tested
     * @returns {Promise<Job>} */
    const checked = async (sha, checkRuns, more = {}) => {
      await t.services.queue.enqueue(
        {
          project: project.id,
          title: 'Check',
          prompt: 'checks',
          mode: 'ro',
          baseRef: sha,
          metadata: { checks: [lint, unit], ...more.metadata },
        },
        queue
      );
      const job = await lease();
      t.clock.advance(1000);
      return t.services.queue.complete(job.id, job.leaseToken, {
        metadata: {
          checkRuns,
          mergeReport: verdictsOf(job.metadata.checks, checkRuns),
          baseCommit: more.baseCommit ?? sha,
        },
      });
    };
    /** @param {string} sha @param {CheckRun[]} runs
     * @returns {Promise<void>} */
    const landed = async (sha, runs) => {
      const job = await checked(sha, runs);
      await t.services.checkHistory.countLanded(job, 'main', [sha]);
    };

    it('an unlanded job adds its failures, and no clean run, flake or slow test', async () => {
      const { queue: jobs } = t.services;
      const slow = [
        { id: testId(1), file: 'a.js', name: 'slow', durationMs: 40_000 },
      ];
      const passed = await work();
      await jobs.complete(passed.id, passed.leaseToken, {
        metadata: {
          checkRuns: [
            ran(0),
            ran(1, { code: 1, state: 'retry', compact: red.compact }),
            ran(1, { state: 'flaky', compact: report(3), slow }),
            ran(1, { state: 'target', code: 1, compact: red.compact }),
          ],
        },
      });
      const none = await rows();
      assert.deepEqual(none, []);

      const failed = await work();
      await jobs.fail(failed.id, failed.leaseToken, {
        error: 'blocked: gate failing',
        retryable: false,
        checkRuns: [ran(0), { ...red, slow }],
      });
      const [step, test, ...rest] = await rows();
      assert.deepEqual(rest, []);
      assert.deepEqual(
        [step.item, step.test, step.kind, step.name, step.result],
        [idOf(unit), '', 'local', 'npm test', 'failed']
      );
      assert.equal(Number(step.failures), 1);
      assert.equal(step.job_id, failed.id);
      assert.deepEqual(
        [test.test, test.name, test.folder, test.result],
        [testId(1), 'case 1', 'test/part', 'failed']
      );
      assert.ok([step, test].every(row => Number(row.landed) === 0));
      const counted = await t.services.checkHistory.summary(project.id);
      assert.deepEqual(counted, []);
    });

    it('counts a check of the queue once its commit landed, one time', async () => {
      const job = await checked(commit('a'), [ran(0), red]);
      const before = await t.services.checkHistory.summary(project.id);
      assert.deepEqual(before, []);

      const { countLanded } = t.services.checkHistory;
      await countLanded(job, 'main', [commit('b')]);
      const other = await rows('landed=1');
      assert.deepEqual(other, [], 'another commit landed');

      await countLanded(job, 'main', [commit('a')]);
      const once = await rows();
      assert.equal(once.length, 3, 'two steps and one test');
      assert.ok(once.every(row => row.sha === commit('a')));
      assert.ok(once.every(row => row.branch === 'main'));
      assert.ok(once.every(row => Number(row.landed) === 1));
      await countLanded(job, 'main', [commit('a')]);
      const twice = await rows();
      assert.deepEqual(twice, once);
    });

    it('says of a green check only with a report that no test failed', async () => {
      await landed(commit('a'), [ran(0), ran(1, { compact: report(3) })]);
      const found = await rows("test=''");
      assert.deepEqual(
        new Map(found.map(row => [row.name, row.failures])),
        new Map([
          ['npm run lint', null],
          ['npm test', 0],
        ])
      );
    });

    it('keeps the tests that a runner printed, as such', async () => {
      const failed = await work();
      await t.services.queue.fail(failed.id, failed.leaseToken, {
        error: 'blocked: gate failing',
        retryable: false,
        checkRuns: [ran(1, { code: 1, seen: printed(1) })],
      });
      const own = await rows();
      assert.deepEqual(
        own.map(row => [row.kind, row.name, row.folder, row.result]),
        [
          ['seen', 'npm test', '', 'failed'],
          ['seen', 'case 0', 'test', 'failed'],
        ]
      );
      assert.equal(Number(own[0].failures), 1);
      assert.ok(own.every(row => Number(row.landed) === 0));

      await landed(commit('a'), [ran(0), ran(1, { seen: printed(0) })]);
      const green = await rows('landed=1');
      assert.deepEqual(
        new Map(green.map(row => [row.name, [row.kind, row.failures]])),
        new Map([
          ['npm run lint', ['local', null]],
          ['npm test', ['seen', 0]],
          ['slow', ['seen', null]],
        ])
      );
      // A report says more, so its tests keep the kind of the step.
      await landed(commit('b'), [ran(0), red]);
      const [test] = await rows("test<>'' AND result='failed' AND landed=1");
      assert.equal(test.kind, 'local');
    });

    it('labels a test that only a runner named, and stays silent about the rest', async () => {
      const { checkHistory } = t.services;
      for (const letter of ['a', 'b', 'c', 'd', 'e']) {
        await landed(commit(letter), [ran(0), ran(1, { seen: printed(0) })]);
      }
      // Nothing could read these, which ends no label.
      for (const letter of ['1', '2', '3', '4', '5', '6']) {
        await landed(commit(letter), [ran(0), ran(1)]);
      }
      const found = await checkHistory.overview(project);
      const step = found.find(({ name }) => name === 'npm test');
      assert.deepEqual(
        step?.tests.map(({ name, labels, longestMs }) => [
          name,
          labels,
          longestMs,
        ]),
        [['slow', ['slow'], 40_000]]
      );
      assert.equal(step?.kind, 'local');
    });

    it('calls no test flaky or broken because a runner printed its name', async () => {
      // Red and green on each commit. Nobody knows whether it ran in the green ones.
      for (const letter of ['a', 'b', 'c', 'd', 'e', 'f']) {
        await landed(commit(letter), [
          ran(0),
          ran(1, { code: 1, seen: printed(1) }),
        ]);
        // Not even if a node says so: our reader gives these two ids.
        const [, slow] = printed(1).tests;
        const tests = [slow, { ...slow, id: testId(0), name: 'case 0' }];
        const seen = { ...printed(0), tests };
        await landed(commit(letter), [ran(0), ran(1, { seen })]);
        t.clock.advance(1000);
      }
      const { checkHistory } = t.services;
      const checks = await checkHistory.overview(project);
      const step = checks.find(({ name }) => name === 'npm test');
      assert.deepEqual(
        step?.tests.map(({ name, labels, failed, flaky, seen }) => [
          name,
          labels,
          failed,
          flaky,
          seen,
        ]),
        [
          ['case 0', ['slow'], 6, 0, true],
          ['slow', ['slow'], 0, 0, true],
        ]
      );
      assert.deepEqual(step?.labels, ['flaky'], 'of the check itself it is so');
      const { checks: known } = await checkHistory.explain(project, ['j']);
      assert.deepEqual(
        known.map(check => check.tests),
        [[]]
      );
    });

    it('says nothing of tests that a runner repeated until they passed', async () => {
      // Playwright counts them, but it takes one that was skipped then for one too.
      const seen = {
        ...printed(0),
        format: /** @type {const} */ ('playwright'),
        flaky: 2,
      };
      for (const letter of ['a', 'b', 'c', 'd', 'e']) {
        await landed(commit(letter), [ran(0), ran(1, { seen })]);
      }
      const { checkHistory } = t.services;
      const checks = await checkHistory.overview(project);
      const step = checks.find(({ name }) => name === 'npm test');
      assert.deepEqual(
        [step?.labels, step?.failed, step?.flaky, step?.share],
        [[], 0, 0, { passed: 5, of: 5 }]
      );
      assert.deepEqual(
        step?.tests.map(({ name, labels, failed, flaky }) => [
          name,
          labels,
          failed,
          flaky,
        ]),
        [['slow', ['slow'], 0, 0]]
      );
    });

    it('takes no test for fast in a run without times', async () => {
      for (const letter of ['a', 'b', 'c', 'd', 'e']) {
        await landed(commit(letter), [ran(0), ran(1, { seen: printed(0) })]);
      }
      // Another reporter, which says only which tests failed.
      const { tests, ...sums } = printed(1);
      const [failed] = tests;
      const seen = { ...sums, untimed: true, tests: [failed] };
      for (const letter of ['1', '2', '3', '4', '5', '6']) {
        await landed(commit(letter), [ran(0), ran(1, { code: 1, seen })]);
      }
      const { checkHistory } = t.services;
      const checks = await checkHistory.overview(project);
      const step = checks.find(({ name }) => name === 'npm test');
      assert.deepEqual(
        step?.tests.map(({ name, labels, failed: count }) => [
          name,
          labels,
          count,
        ]),
        [
          ['slow', ['slow'], 0],
          ['case 0', [], 6],
        ]
      );
    });

    it('never counts what a runner printed together with a report', async () => {
      const id = testId(1);
      const test = { id, file: 'a.js', name: 'one', durationMs: 40_000 };
      const seen = {
        ...printed(0),
        tests: [{ ...test, result: /** @type {const} */ ('passed') }],
      };
      const letters = ['a', 'b', 'c', 'd', 'e', 'f', '1', '2'];
      for (const [n, letter] of letters.entries()) {
        // Slow in each run, but in only four of each kind.
        const run = n % 2 ? { seen } : { compact: report(3), slow: [test] };
        await landed(commit(letter), [ran(0), ran(1, run)]);
      }
      const checks = await t.services.checkHistory.overview(project);
      const step = checks.find(({ name }) => name === 'npm test');
      assert.deepEqual(
        step?.tests.map(own => [own.name, own.labels, Boolean(own.seen)]),
        [
          ['one', [], false],
          ['one', [], true],
        ]
      );
    });

    it('shows ten printed tests beside those of a report, not instead of them', async () => {
      await landed(commit('a'), [ran(0), red]);
      for (const letter of ['b', 'c']) {
        const seen = printed(20);
        await landed(commit(letter), [ran(0), ran(1, { code: 1, seen })]);
      }
      const checks = await t.services.checkHistory.overview(project);
      const step = checks.find(({ name }) => name === 'npm test');
      const tests = step?.tests ?? [];
      assert.deepEqual(
        tests.filter(test => !test.seen).map(test => test.name),
        ['case 1']
      );
      assert.equal(tests.length, 11);
    });

    it('gives the tests of a report the first places of a job', async () => {
      const checks = Array.from({ length: 12 }, (_, n) => ['check', `${n}`]);
      await t.services.projects.update(project.id, {
        providerOverrides: { mergeQueue: { checks } },
      });
      const failed = await work();
      await t.services.queue.fail(failed.id, failed.leaseToken, {
        error: 'red',
        retryable: false,
        checkRuns: checks.map((argv, index) => ({
          ...ran(1, { code: 1 }),
          index,
          command: JSON.stringify(argv),
          commandId: idOf(argv),
          ...(index < 11 ? { seen: printed(20) } : { compact: red.compact }),
        })),
      });
      const stored = await rows("test<>''");
      assert.equal(stored.length, 200);
      assert.equal(stored.filter(row => row.kind === 'local').length, 1);
    });

    it('names at most 20 tests of a run and says how many failed', async () => {
      const failed = await work();
      await t.services.queue.fail(failed.id, failed.leaseToken, {
        error: 'blocked: gate failing',
        retryable: false,
        checkRuns: [
          ran(1, { code: 1, seen: { ...printed(20), failed: 5000 } }),
        ],
      });
      const [step, ...tests] = await rows();
      assert.equal(Number(step.failures), 5000);
      assert.equal(tests.length, 20);
      const { failures } = await t.services.checkHistory.explain(project, [
        failed.id,
      ]);
      assert.equal(failures[0].tests, null, 'nothing explains them');
    });

    it('takes the commit and the steps from its own job, not from the report', async () => {
      const { countLanded } = t.services.checkHistory;
      const elsewhere = await checked(commit('a'), [ran(0), red], {
        baseCommit: commit('b'),
      });
      await countLanded(elsewhere, 'main', [commit('a'), commit('b')]);
      const forged = await checked(commit('a'), [
        ran(0, { commandId: idOf(['curl']) }),
        ran(7),
      ]);
      await countLanded(forged, 'main', [commit('a')]);
      const found = await rows();
      assert.deepEqual(found, []);

      const author = await work();
      const done = await t.services.queue.complete(
        author.id,
        author.leaseToken,
        {
          metadata: {
            baseCommit: commit('a'),
            commit: commit('a'),
            checks: [lint, unit],
            checkRuns: [ran(0), ran(1, { state: 'target' })],
          },
        }
      );
      await countLanded(done, 'main', [commit('a')]);
      for (const mode of /** @type {const} */ (['rw', 'ro'])) {
        await t.services.queue.enqueue(
          {
            project: project.id,
            title: 'Check',
            prompt: 'checks',
            mode,
            baseRef: commit('a'),
            metadata: { checks: [lint, unit] },
          },
          { by: 'person:a' }
        );
        const job = await lease();
        const posing = await t.services.queue.complete(job.id, job.leaseToken, {
          metadata: {
            baseCommit: commit('a'),
            checkRuns: [ran(0)],
            mergeReport: ['ok', 'ok'],
          },
        });
        assert.deepEqual(posing.metadata.checks, [lint, unit]);
        await countLanded(posing, 'main', [commit('a')]);
      }
      const own = await checked(commit('a'), [ran(0)]);
      const proof = { ...own.metadata, ruleProof: { digest: 'x' } };
      await countLanded({ ...own, metadata: proof }, 'main', [commit('a')]);
      const still = await rows();
      assert.deepEqual(still, [], 'neither the author nor a proof counts');

      const unknown = await work();
      await t.services.queue.fail(unknown.id, unknown.leaseToken, {
        error: 'red',
        retryable: false,
        checkRuns: [ran(5, { code: 1 })],
      });
      const steps = await rows();
      assert.deepEqual(steps, [], 'a step the project does not have');
    });

    it('writes nothing for a lost lease, and only to the project of the job', async () => {
      const other = await createProject(t.services, 'other');
      const job = await work();
      await assert.rejects(
        t.services.queue.fail(job.id, 'forged', {
          error: 'red',
          checkRuns: [red],
        }),
        { code: 'E_CONFLICT' }
      );
      const none = await rows();
      assert.deepEqual(none, []);
      const failure = {
        error: 'red',
        retryable: false,
        checkRuns: [/** @type {any} */ ({ ...red, project: other.id })],
      };
      await t.services.queue.fail(job.id, job.leaseToken, failure);
      await assert.rejects(
        t.services.queue.fail(job.id, job.leaseToken, failure),
        { code: 'E_CONFLICT' }
      );
      const found = await rows();
      assert.equal(found.length, 2);
      assert.ok(found.every(row => row.project_id === project.id));
    });

    it('takes the reports of a node of an older release', async () => {
      /** @type {CheckRun} */
      const old = {
        index: 1,
        command: JSON.stringify(unit),
        durationMs: 700,
        code: 1,
        reason: 'exit',
        tests: [
          {
            id: testId(1),
            file: 'a.test.mjs',
            name: 'one\u0000two',
            status: 'failed',
            message: 'f'.repeat(64),
          },
        ],
      };
      await landed(commit('a'), [old]);
      const job = await work();
      await t.services.queue.fail(job.id, job.leaseToken, {
        error: 'red',
        retryable: false,
        checkRuns: [old],
      });
      const found = await rows("test=''");
      assert.deepEqual(
        found.map(row => [row.item, row.result, Number(row.landed)]).toSorted(),
        [
          [idOf(unit), 'failed', 0],
          [idOf(unit), 'failed', 1],
        ]
      );
      // One that keeps no measurements still settles its jobs, without a run.
      const silent = await checked(commit('b'), []);
      await t.services.checkHistory.countLanded(silent, 'main', [commit('b')]);
      const same = await rows("test=''");
      assert.equal(same.length, 2);
    });

    it('settles a job whose project has settings nobody can read', async () => {
      const job = await work();
      await t.store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
        JSON.stringify({ mergeQueue: { checks: 'nonsense' } }),
        project.id,
      ]);
      const done = await t.services.queue.fail(job.id, job.leaseToken, {
        error: 'red',
        retryable: false,
        checkRuns: [red],
      });
      assert.equal(done.state, 'failed');
      const found = await rows();
      assert.deepEqual(found, []);
    });

    it('keeps the target and the commit of an author apart from its failures', async () => {
      await t.services.projects.update(project.id, {
        providerOverrides: {
          mergeQueue: { checks: [unit], jobChecks: [lint] },
        },
      });
      await t.services.queue.enqueue(
        {
          project: project.id,
          title: 'work',
          prompt: 'edit',
          baseRef: commit('a'),
        },
        { by: 'person:a' }
      );
      const job = await lease();
      await t.services.queue.fail(job.id, job.leaseToken, {
        error: 'red',
        retryable: false,
        checkRuns: [
          { ...red, index: 0, state: 'target' },
          ran(0, { code: 1, compact: undefined }),
        ],
      });
      const found = await rows();
      assert.deepEqual(
        found.map(row => [row.item, row.sha, row.branch]),
        [[idOf(lint), null, '']],
        'a check that only jobs run, on no commit'
      );
    });

    it('tells the failures before and after a retry apart', async () => {
      const job = await work();
      const failure = { error: 'red', retryable: false };
      await t.services.queue.fail(job.id, job.leaseToken, {
        ...failure,
        checkRuns: [red],
      });
      await t.services.queue.retry(job.id, { by: 'person:a' });
      const again = await lease();
      assert.equal(again.id, job.id);
      const other = report(3, n => n === 2);
      await t.services.queue.fail(again.id, again.leaseToken, {
        ...failure,
        checkRuns: [ran(1, { code: 1, compact: other })],
      });
      const tests = await rows("test<>''");
      assert.deepEqual(tests.map(row => row.name).toSorted(), [
        'case 1',
        'case 2',
      ]);
      assert.equal(new Set(tests.map(row => row.run)).size, 2);
    });

    it('counts no check that did not end by itself, and finds the failed ones', async () => {
      const job = await checked(commit('a'), [ran(0), red]);
      const { countLanded, waitingJobs } = t.services.checkHistory;
      for (const state of /** @type {const} */ ([
        'cancelled',
        'failed',
        'parked',
        'running',
      ])) {
        await countLanded({ ...job, state }, 'main', [commit('a')]);
      }
      const none = await rows('landed=1');
      assert.deepEqual(none, []);
      const found = await waitingJobs(project.id, [commit('a'), commit('b')]);
      assert.deepEqual(found, [job.id]);
      const other = await waitingJobs(project.id, [commit('b')]);
      assert.deepEqual(other, []);
      const nothing = await waitingJobs(project.id, []);
      assert.deepEqual(nothing, []);
    });

    it('believes a flake only of a failure that its node ran again', async () => {
      const compact = report(3);
      const bad = { code: 1, compact: red.compact };
      // The retry passed, but nobody compared the two.
      await landed(commit('a'), [ran(1, bad), ran(1, { compact })]);
      // The first run had passed already.
      await landed(commit('b'), [ran(1), ran(1, { state: 'flaky', compact })]);
      const steps = await rows("test=''");
      assert.deepEqual(
        steps.map(row => row.result),
        ['failed', 'passed']
      );
      const flakes = await rows("result='flaky'");
      assert.deepEqual(flakes, []);
    });

    it('keeps at most 200 tests of one job', async () => {
      const checks = Array.from({ length: 12 }, (_, n) => ['test', `${n}`]);
      const compact = report(30, () => true);
      const runs = checks.map((argv, index) => ({
        ...ran(index, { code: 1, compact }),
        commandId: idOf(argv),
      }));
      const job = await checked(commit('a'), runs, { metadata: { checks } });
      await t.services.checkHistory.countLanded(job, 'main', [commit('a')]);
      const steps = await rows("test=''");
      assert.equal(steps.length, 12);
      const tests = await rows("test<>''");
      assert.equal(tests.length, 200);
    });

    it('sums up neither unlanded tests nor what is too old', async () => {
      await landed(commit('a'), [red]);
      await t.store.run(
        `INSERT INTO check_history(project_id,item,run,test,kind,name,folder,node,sha,branch,event,landed,at,result)
         SELECT project_id,item,run,?,kind,'unlanded',folder,node,sha,'','',0,at,'failed' FROM check_history WHERE test='' AND result='failed'`,
        [testId(77)]
      );
      const { summary } = t.services.checkHistory;
      const [item] = await summary(project.id);
      assert.deepEqual(
        item.tests.map(test => test.name),
        ['case 1']
      );
      t.clock.advance(91 * DAY);
      const later = await summary(project.id);
      assert.deepEqual(later, []);
    });

    it('writes many rows in few statements, and no key twice', async () => {
      const results = Array.from({ length: 2500 }, (_, n) => ({
        run: `${n % 1250}.1`,
        sha: commit('a'),
        branch: n < 1250 ? 'main' : 'next',
        event: 'push',
        at: t.clock.now(),
        step: {
          item: 'step',
          kind: /** @type {const} */ ('github'),
          name: 'step',
          result: /** @type {const} */ ('passed'),
          durationMs: 5,
          failures: null,
          tests: [],
        },
      }));
      const { ci } = t.services;
      const scope = { project: project.id, config: 'x' };
      const before = await ci.readSteps(scope);
      const inserts = mock.method(t.store, 'run');
      await ci.saveSteps(scope, before, {
        branches: { main: ['1.1'] },
        changes: { closed: [], failed: [] },
        results,
        source: project.source,
      });
      const count = inserts.mock.calls.filter(call =>
        call.arguments[0].includes('INTO check_history')
      ).length;
      inserts.mock.restore();
      assert.equal(count, 2);
      const found = await rows();
      assert.equal(found.length, 1250);
      assert.ok(found.every(row => row.branch === 'main'));
    });

    it('a step whose end says nothing is unclear, and no run', async () => {
      const ends = [
        [ran(1, { code: null, reason: 'timeout' })],
        [ran(1, { code: 1, reason: 'cancelled' })],
        [ran(1, { code: null, reason: 'SIGKILL' })],
        [ran(1, { code: null, reason: 'spawn-error' })],
        [ran(1, { code: 126 })],
        [ran(1, { code: 137 })],
        [ran(1, { code: 165 })],
        [red, ran(1, { code: 137 })],
        [red, ran(1), ran(1)],
        // It says nothing at all about the step, or names another one.
        [],
        [ran(1, { commandId: idOf(['curl']) })],
      ];
      for (const [i, runs] of ends.entries()) {
        await landed(i.toString(16).padStart(40, '0'), [ran(0), ...runs]);
      }
      const lost = await unclear();
      assert.deepEqual(lost, Array(ends.length).fill('npm test 1 node'));
      const items = await t.services.checkHistory.summary(project.id);
      assert.deepEqual(
        items
          .map(item => [item.name, item.runs, item.failed, item.unclear])
          .toSorted(),
        [
          ['npm run lint', ends.length, 0, 0],
          ['npm test', 0, 0, ends.length],
        ]
      );
      const none = await t.services.checkHistory.runsOf(project.id, idOf(unit));
      assert.deepEqual(none, []);
      // Other codes are the command's own.
      await landed(commit('a'), [ran(0), ran(1, { code: 125 })]);
      await landed(commit('b'), [ran(0), ran(1, { code: 255 })]);
      const own = await rows("result='failed'");
      assert.equal(own.length, 2);
    });

    it('a report that nobody can read, or about another commit, is unclear', async () => {
      const { countLanded } = t.services.checkHistory;
      const broken = await checked(
        commit('a'),
        /** @type {any} */ ('nonsense')
      );
      await countLanded(broken, 'main', [commit('a')]);
      const both = await unclear();
      assert.deepEqual(both, ['npm run lint 1 node', 'npm test 1 node']);
      const said = lines.filter(line => line.includes(broken.id));
      assert.equal(said.length, 1);
      const elsewhere = await checked(commit('b'), [ran(0), ran(1)], {
        baseCommit: commit('c'),
      });
      await countLanded(elsewhere, 'main', [commit('b'), commit('c')]);
      const four = await unclear();
      assert.equal(four.length, 4);
      const old = await checked(commit('d'), /** @type {any} */ (undefined));
      await countLanded(old, 'main', [commit('d')]);
      const same = await unclear();
      assert.equal(same.length, 6, 'a node that measures nothing');
      const clear = await rows();
      assert.deepEqual(clear, []);
    });

    /** Start a check job of the queue.
     * @param {string} nodeId - Who takes it
     * @returns {ReturnType<typeof lease>} */
    const checking = async nodeId => {
      const job = await t.services.queue.lease({ nodeId });
      assert.ok(job);
      await t.services.queue.markRunning(job.id, job.leaseToken);
      return job;
    };
    const check = () =>
      t.services.queue.enqueue(
        {
          project: project.id,
          title: 'Check',
          prompt: 'checks',
          mode: 'ro',
          baseRef: commit('a'),
          maxAttempts: 2,
          metadata: { checks: [lint, unit] },
        },
        queue
      );

    it('a pass on another node does not hide that the first ran out of memory', async () => {
      await check();
      const first = await checking('small');
      t.clock.advance(1000);
      await t.services.queue.fail(first.id, first.leaseToken, {
        error: 'ran out of memory',
        kind: 'memory',
        memory: { peak: 1, oom: true },
        retryable: true,
        checkRuns: [ran(0), ran(1, { code: null, reason: 'SIGKILL' })],
      });
      const waits = await unclear();
      assert.deepEqual(waits, ['npm test 0 small']);
      t.clock.advance(3_600_000);
      const second = await checking('big');
      assert.equal(second.id, first.id);
      const done = await t.services.queue.complete(
        second.id,
        second.leaseToken,
        {
          metadata: {
            baseCommit: commit('a'),
            checkRuns: [ran(0), ran(1)],
            mergeReport: ['ok', 'ok'],
            node: 'forged',
            leaseNode: 'forged',
          },
        }
      );
      const { countLanded, countWaiting, runsOf, summary, waitingJobs } =
        t.services.checkHistory;
      const jobs = await waitingJobs(project.id, [commit('a')]);
      assert.deepEqual(jobs, [done.id]);
      await countLanded(done, 'main', [commit('a')]);
      await countWaiting(project.id, 'main', [commit('b')]);
      const still = await unclear();
      assert.deepEqual(still, ['npm test 0 small'], 'another commit landed');
      await countWaiting(project.id, 'main', [commit('a')]);
      const counts = await unclear();
      assert.deepEqual(counts, ['npm test 1 small']);
      const runs = await runsOf(project.id, idOf(unit));
      assert.deepEqual(
        runs.map(run => [run.result, run.node, run.branch]),
        [['passed', 'big', 'main']]
      );
      const items = await summary(project.id);
      const step = items.find(item => item.item === idOf(unit));
      assert.deepEqual([step?.runs, step?.unclear], [1, 1]);
    });

    it('keeps the node of each attempt of an author', async () => {
      await t.services.queue.enqueue(
        { project: project.id, title: 'work', prompt: 'edit', maxAttempts: 2 },
        { by: 'person:a' }
      );
      for (const nodeId of ['one', 'two']) {
        const job = await checking(nodeId);
        await t.services.queue.fail(job.id, job.leaseToken, {
          error: 'red',
          retryable: true,
          checkRuns: [red],
        });
        t.clock.advance(3_600_000);
      }
      const steps = await rows("test=''");
      assert.deepEqual(steps.map(row => row.node).toSorted(), ['one', 'two']);
      const none = await unclear();
      assert.deepEqual(none, []);
    });

    it('a check job that did not succeed hides no step, whatever it says', async () => {
      const hung = ran(1, { code: null, reason: 'timeout' });
      const both = ['npm run lint unclear', 'npm test unclear'];
      /** @type {[string|undefined,CheckRun[]|undefined,string[]][]} */
      const ends = [
        // Only what passed is named, or all passed and it still broke off.
        [undefined, [ran(0)], ['npm test unclear']],
        ['timeout', [ran(0)], ['npm test unclear']],
        [undefined, [ran(0), ran(1)], both],
        // The reason is the node's own word, also that nothing began.
        ['setup', undefined, both],
        ['setup', [ran(0)], ['npm test unclear']],
        ['git-credentials', undefined, both],
        ['memory', undefined, both],
        [undefined, undefined, both],
        [undefined, [], both],
        ['timeout', [ran(0), hung], ['npm test unclear']],
        ['timeout', [{ ...hung, index: 0, commandId: idOf(lint) }], both],
        // A failure of its own stays one, unless something ran out.
        [
          'timeout',
          [ran(0, { code: 1 }), hung],
          ['npm run lint failed', both[1]],
        ],
        [undefined, [ran(0), ran(1, { code: 1 })], ['npm test failed']],
        ['setup', [ran(0), ran(1, { code: 1 })], ['npm test failed']],
        ['disk', [ran(0), ran(1, { code: 1 })], ['npm test unclear']],
        ['memory', [ran(0), ran(1, { code: 1 })], ['npm test unclear']],
      ];
      /** @type {string[][]} */
      const seen = [];
      for (const [kind, checkRuns] of ends) {
        await t.store.run('DELETE FROM check_history');
        await check();
        const job = await checking('node');
        await t.services.queue.fail(job.id, job.leaseToken, {
          error: 'it ended',
          kind: /** @type {any} */ (kind),
          retryable: false,
          checkRuns,
        });
        const found = await t.store.all(
          'SELECT name,result,landed FROM check_history ORDER BY name'
        );
        assert.ok(found.every(row => Number(row.landed) === 0));
        seen.push(found.map(row => `${row.name} ${row.result}`));
      }
      assert.deepEqual(
        seen.map((steps, i) => [i, steps]),
        ends.map(([, , steps], i) => [i, steps])
      );
    });

    it('a check job that somebody stopped leaves nothing', async () => {
      const by = { by: 'merge-queue', reason: 'no longer needed' };
      const { queue: jobs } = t.services;
      const late = { baseCommit: commit('a'), checkRuns: [ran(0), red] };
      for (const state of ['queued', 'leased', 'running']) {
        const { id } = await check();
        let held;
        if (state !== 'queued') {
          held = await jobs.lease({ nodeId: 'node' });
          assert.ok(held);
        }
        if (held && state === 'running') {
          await jobs.markRunning(id, held.leaseToken);
        }
        const stopped = await jobs.cancel(id, by);
        assert.equal(stopped.state, 'cancelled');
        if (held) {
          const { leaseToken } = held;
          await assert.rejects(
            jobs.fail(id, leaseToken, { error: 'cancelled', kind: 'process' })
          );
          await assert.rejects(
            jobs.complete(id, leaseToken, { metadata: late })
          );
        }
        t.clock.advance(3_600_000);
        await jobs.reclaimExpired();
        await t.services.checkHistory.countLanded(stopped, 'main', [
          commit('a'),
        ]);
        await t.services.checkHistory.countWaiting(project.id, 'main', [
          commit('a'),
        ]);
      }
      const found = await t.store.all('SELECT * FROM check_history');
      assert.deepEqual(found, []);
    });

    it('blames no author for a full disk, and no step for a pass beside it', async () => {
      const job = await work();
      await t.services.queue.fail(job.id, job.leaseToken, {
        error: 'no space left on device',
        kind: 'disk',
        retryable: false,
        checkRuns: [red],
      });
      const none = await rows();
      assert.deepEqual(none, []);
      const nothing = await unclear();
      assert.deepEqual(nothing, []);
      // One command twice is one step, and its second run ended without a word.
      const twice = await checked(
        commit('a'),
        [ran(1, { index: 0 }), ran(1, { code: 137 })],
        { metadata: { checks: [unit, unit] } }
      );
      await t.services.checkHistory.countLanded(twice, 'main', [commit('a')]);
      const lost = await unclear();
      assert.deepEqual(lost, ['npm test 1 node']);
      const passed = await rows();
      assert.deepEqual(passed, []);
    });

    it('a node that went away leaves its checks unclear', async () => {
      await check();
      await check();
      const running = await checking('gone');
      const waiting = await t.services.queue.lease({ nodeId: 'gone' });
      const own = await work();
      await t.services.queue.markRunning(own.id, own.leaseToken);
      t.clock.advance(3_600_000);
      const reclaimed = await t.services.queue.reclaimExpired();
      assert.deepEqual(
        [...reclaimed.requeued, ...reclaimed.parked].toSorted(),
        [running.id, waiting?.id, own.id].toSorted()
      );
      assert.deepEqual(Object.keys(reclaimed), ['requeued', 'parked']);
      const lost = await unclear();
      // Also of the job that never said it had started.
      const one = ['npm run lint 0 gone', 'npm test 0 gone'];
      assert.deepEqual(lost, [...one, ...one].toSorted());
      await assert.rejects(
        t.services.queue.complete(running.id, running.leaseToken, {
          metadata: { baseCommit: commit('a'), checkRuns: [ran(0), ran(1)] },
        }),
        { code: 'E_CONFLICT' }
      );
      const same = await unclear();
      assert.deepEqual(same, lost);
    });

    it('unclear steps push out no run and do not pile up', async () => {
      const at = t.clock.now();
      /** @param {string} name - Of the runs
       * @param {number} count - How many, one a minute
       * @param {string} result - How they went
       * @param {number} from - Minutes ago */
      const add = async (name, count, result, from) => {
        for (let n = 0; n < count; n++) {
          await t.store.run(
            `INSERT INTO check_history(project_id,item,run,test,kind,name,folder,node,sha,branch,event,landed,at,result)
             VALUES(?,'step',?,'','local','step','','n',?,'main','',1,?,?)`,
            [
              project.id,
              `${name}-${n}`,
              `${name}-${n}`,
              at - (from + n) * 60_000,
              result,
            ]
          );
        }
      };
      const { prune, runsOf, summary } = t.services.checkHistory;
      const state = async () => {
        const [item] = await summary(project.id);
        const runs = await runsOf(project.id, 'step');
        return [item.runs, runs.length, item.unclear];
      };
      await add('new', 40, 'unclear', 0);
      const only = await state();
      assert.deepEqual(only, [0, 0, 24]);
      await add('real', 30, 'passed', 100);
      await add('between', 5, 'unclear', 110);
      await add('old', 10, 'unclear', 200);
      const before = await state();
      assert.deepEqual(before, [24, 24, 24]);
      await prune(at - 90 * DAY);
      const after = await state();
      assert.deepEqual(after, before);
      const [{ n }] = await t.store.all(
        'SELECT COUNT(*) AS n FROM check_history'
      );
      assert.equal(Number(n), 48);

      await t.store.run("DELETE FROM check_history WHERE run LIKE 'new%'");
      await add('between', 5, 'unclear', 110);
      await add('old', 10, 'unclear', 200);
      const around = await state();
      assert.deepEqual(around, [24, 24, 5], 'older than all runs, it is over');
    });

    it('a broken report stores nothing, logs once and leaves the job alone', async () => {
      for (const checkRuns of [
        'nonsense',
        [{ ...red, durationMs: -1 }],
        [{ ...red, compact: { count: 1 } }],
      ]) {
        lines.length = 0;
        const job = await work();
        const done = await t.services.queue.complete(job.id, job.leaseToken, {
          metadata: { checkRuns },
        });
        assert.equal(done.state, 'succeeded');
        const said = lines.filter(line => line.includes(job.id));
        assert.equal(said.length, 1);
      }
      const found = await rows();
      assert.deepEqual(found, []);
    });

    it('keeps names short, on one line and without secrets', async () => {
      const token = `ghp_${'a'.repeat(36)}`;
      const compact = compactTests([
        {
          id: testId(1),
          file: 'a.test.mjs',
          name: `one\n\u202etwo\u0007 ${token} ${'x'.repeat(200)}`,
          status: 'failed',
          message: 'f'.repeat(64),
        },
      ]);
      await landed(commit('a'), [ran(1, { code: 1, compact })]);
      const [row] = await rows("test<>''");
      assert.match(row.name, /^one two /);
      assert.ok(!row.name.includes(token));
      assert.ok(row.name.length <= 300);
      assert.equal(row.folder, '');
    });

    it('writes 20 rows for 5,000 failures, and says how many there were', async () => {
      const compact = report(5000, () => true);
      await landed(commit('a'), [ran(1, { code: 1, compact })]);
      await landed(commit('b'), [ran(1, { code: 1, compact })]);
      const tests = await rows(`test<>'' AND sha='${commit('a')}'`);
      assert.equal(tests.length, 20);
      const again = await rows(`test<>'' AND sha='${commit('b')}'`);
      assert.deepEqual(
        tests.map(row => row.test),
        again.map(row => row.test)
      );
      const steps = await rows("test=''");
      assert.deepEqual(
        steps.map(row => Number(row.failures)),
        [5000, 5000]
      );
    });

    it('two daemons that count the same check make one row and no error', async () => {
      const job = await checked(commit('a'), [ran(0), red]);
      const second = createServices({
        store: t.store,
        events: t.events,
        log: pino({ level: 'silent' }),
        clock: t.clock,
        secrets: createSecrets(TEST_KEY),
        paths: t.paths,
        nodeId: 'second',
      });
      const outcome = await overlap(
        t,
        () => t.services.checkHistory.countLanded(job, 'main', [commit('a')]),
        () => second.checkHistory.countLanded(job, 'main', [commit('a')])
      );
      assert.equal(outcome.status, 'fulfilled', outcome.reason);
      const found = await rows();
      assert.equal(found.length, 3);
      assert.deepEqual(lines, []);
    });

    it('sums up the last 24 counted runs of each step', async () => {
      const slow = [
        { id: testId(9), file: 'b/c.js', name: 'slow', durationMs: 40_000 },
      ];
      for (let n = 0; n < 30; n++) {
        const sha = n.toString(16).padStart(40, '0');
        await landed(sha, [ran(0, { durationMs: n })]);
      }
      await landed(commit('a'), [red]);
      await landed(commit('a'), [
        ran(1, { durationMs: 3000, compact: report(3), slow }),
      ]);
      await landed(commit('b'), [
        ran(1, { code: 1, state: 'retry', compact: red.compact }),
        ran(1, { state: 'flaky', compact: report(3), durationMs: 9000 }),
      ]);
      const items = await t.services.checkHistory.summary(project.id);
      const byName = new Map(items.map(item => [item.name, item]));
      const { tests: _, ...first } = byName.get('npm run lint') ?? {};
      assert.deepEqual(first, {
        item: idOf(lint),
        kind: 'local',
        name: 'npm run lint',
        runs: 24,
        passed: 24,
        failed: 0,
        flaky: 0,
        medianMs: 17.5,
        longestMs: 29,
        // The two commits below say nothing about it.
        unclear: 2,
      });
      const step = byName.get('npm test');
      assert.deepEqual(
        [step?.runs, step?.passed, step?.failed, step?.flaky],
        [2, 0, 0, 2]
      );
      assert.equal(step?.longestMs, 3000);
      assert.deepEqual(
        step?.tests.map(test => [test.name, test.folder, test.flaky]),
        [
          ['case 1', 'test/part', 2],
          ['slow', 'b', 0],
        ]
      );
      const runs = await t.services.checkHistory.runsOf(project.id, idOf(unit));
      assert.deepEqual(
        runs.map(run => [run.sha, run.result, run.tests.length]),
        [
          [commit('b'), 'flaky', 1],
          [commit('a'), 'passed', 2],
          [commit('a'), 'failed', 1],
        ]
      );
    });

    it('a skipped or missing test is no pass, and makes nothing flaky or broken', async () => {
      const { checkHistory } = t.services;
      const fails = ran(1, { code: 1, compact: report(3, n => n === 1) });
      /** @param {'skipped'|'gone'|'passed'} how - What the test did in a green run
       * @returns {CheckRun} */
      const green = how => {
        const all = [0, 1, 2].map(n => ({
          id: testId(n),
          file: `test/part/${n}.test.mjs`,
          name: `case ${n}`,
          status: /** @type {'passed'|'skipped'} */ (
            n === 1 && how === 'skipped' ? 'skipped' : 'passed'
          ),
        }));
        const tests = how === 'gone' ? all.toSpliced(1, 1) : all;
        return ran(1, { compact: compactTests(tests) });
      };
      /** Red and green on two commits, then green on three more.
       * @param {'skipped'|'gone'|'passed'} how - What the test did then
       * @returns {Promise<unknown[]>} What is said about it */
      const said = async how => {
        await t.store.run('DELETE FROM check_history');
        for (const letter of ['a', 'b', 'c', 'd', 'e']) {
          if (letter < 'c') {
            await landed(commit(letter), [ran(0), fails]);
          }
          await landed(commit(letter), [ran(0), green(how)]);
        }
        const checks = await checkHistory.overview(project);
        const [step] = checks.filter(({ name }) => name === 'npm test');
        return step.tests.map(test => [
          test.name,
          test.labels,
          test.failed,
          test.flaky,
        ]);
      };
      const skipped = await said('skipped');
      assert.deepEqual(skipped, [['case 1', [], 2, 0]]);
      const gone = await said('gone');
      assert.deepEqual(gone, [['case 1', [], 2, 0]]);
      const passed = await said('passed');
      assert.deepEqual(passed, [['case 1', ['flaky'], 0, 2]]);
    });

    it('sees a flake from its first run on, and names it after the second', async () => {
      const fails = ran(1, { code: 1, compact: report(3, n => n === 1) });
      const passes = ran(1, { compact: report(3) });
      const ctx = /** @type {any} */ ({
        services: t.services,
        log: { warn: assert.fail },
      });
      const lane = { project: project.id, base: 'main' };
      const said = [];
      // Red, run again and landed, on the last two of five commits.
      for (const letter of ['a', 'b', 'c', 'd', 'e']) {
        if (letter > 'c') {
          await checked(commit(letter), [ran(0), fails]);
        }
        const last = await checked(commit(letter), [ran(0), passes]);
        await countChecks(ctx, lane, [commit(letter)], [last.id]);
        const checks = await t.services.checkHistory.overview(project);
        const step = checks.find(({ name }) => name === 'npm test');
        said.push(step?.tests.map(test => [test.labels, test.flaky]));
      }
      assert.deepEqual(said, [[], [], [], [[[], 1]], [[['flaky'], 2]]]);
    });

    it('settles a job whatever numbers its node sends', async () => {
      for (const durationMs of [Number.MAX_SAFE_INTEGER, 2 ** 40]) {
        const job = await work();
        const slow = [
          { id: testId(1), file: 'a.js', name: 'slow', durationMs },
        ];
        const done = await t.services.queue.fail(job.id, job.leaseToken, {
          error: 'red',
          retryable: false,
          checkRuns: [{ ...red, durationMs, slow }],
        });
        assert.equal(done.state, 'failed');
      }
      /** @type {any[]} */
      const odd = [-1, 1.5, 2 ** 31, Number.NaN, Infinity, 'x', undefined];
      const source = {
        project: project.id,
        run: 'r',
        job: null,
        node: '',
        sha: null,
        branch: '',
        event: '',
        landed: false,
        at: 1,
      };
      for (const failures of odd) {
        const step = { item: 'i', name: 'n', result: 'failed', tests: [] };
        const [row] = rowsOf(source, [
          /** @type {any} */ ({ ...step, kind: 'local', failures }),
        ]);
        assert.equal(row.at(-1), null, String(failures));
        await saveResults({ store: t.store }, [row]);
      }
    });

    it('a project takes its results along', async () => {
      await landed(commit('a'), [ran(0), red]);
      await t.store.run('DELETE FROM jobs WHERE project_id=?', [project.id]);
      const kept = await rows();
      assert.equal(kept.length, 3);
      await t.services.projects.remove(project.id);
      const found = await rows();
      assert.deepEqual(found, []);
    });

    it('keeps 24 landed runs and 90 days, a bounded part per pass, by index', async () => {
      const now = t.clock.now();
      // 60 steps with 800 runs each, one failed test in every run, and 4,000
      // failures of unlanded work, over 100 days.
      const numbers =
        driver === 'postgres' ? 'generate_series(0,799) AS s(r)' : 's';
      const recursive =
        driver === 'postgres'
          ? 'WITH i AS (SELECT generate_series(0,59) AS i)'
          : `WITH RECURSIVE s(r) AS (SELECT 0 UNION ALL SELECT r+1 FROM s WHERE r<799),
             i(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM i WHERE i<59)`;
      for (const test of ['', testId(1)]) {
        await t.store.run(
          `INSERT INTO check_history(project_id,item,run,test,kind,name,folder,node,sha,branch,event,landed,at,duration_ms,result)
           ${recursive} SELECT ?,'step-'||i,'run-'||r,?,'local','step','','n','sha-'||r,'main','',1,${now}-CAST(r AS BIGINT)*${DAY / 8},5,'failed'
           FROM i CROSS JOIN ${numbers}`,
          [project.id, test]
        );
      }
      await t.store.run(
        `INSERT INTO check_history(project_id,item,run,test,kind,name,folder,node,branch,event,landed,at,duration_ms,result)
         ${recursive} SELECT ?,'step-'||i,'job-'||r,'','local','step','','n','','',0,${now}-CAST(r AS BIGINT)*${DAY / 8},5,'failed'
         FROM i CROSS JOIN ${numbers} WHERE r%12=0`,
        [project.id]
      );
      const [{ n: size }] = await t.store.all(
        'SELECT COUNT(*) AS n FROM check_history'
      );
      assert.ok(Number(size) >= 100_000, String(size));

      const { summary, prune } = t.services.checkHistory;
      const items = await summary(project.id);
      assert.equal(items.length, 60);
      assert.ok(items.every(item => item.runs === 24));

      const first = await prune(now - 90 * DAY);
      assert.ok(first >= 10_000 && first < 12_000, String(first));
      let passes = 1;
      for (;;) {
        const gone = await prune(now - 90 * DAY);
        if (!gone) {
          break;
        }
        passes++;
      }
      assert.ok(passes < 12, String(passes));
      const [left] = await t.store.all(
        `SELECT COUNT(*) AS n, MIN(at) AS oldest FROM check_history WHERE landed=1`
      );
      assert.equal(Number(left.n), 60 * 24 * 2);
      const [own] = await t.store.all(
        'SELECT COUNT(*) AS n, MIN(at) AS oldest FROM check_history WHERE landed=0'
      );
      // 67 failures of each step, of which 61 are not too old.
      assert.equal(Number(own.n), 60 * 61);
      assert.ok(Number(own.oldest) >= now - 90 * DAY);
      const after = await summary(project.id);
      assert.deepEqual(after, items);
    });

    if (driver === 'postgres') {
      it('two red jobs of one project that end together both settle', async () => {
        const first = await work();
        const second = await work();
        const jobs = [first, second];
        // A comparison with the target takes the project for itself.
        const target = { ...red, state: /** @type {const} */ ('target') };
        const run = t.store.run.bind(t.store);
        let written = 0;
        // Neither goes on after its insert before the other wrote or waits.
        mock.method(t.store, 'run', async (/** @type {any[]} */ ...args) => {
          const [sql, params] = args;
          const result = await run(sql, params);
          if (sql.includes('INTO check_history')) {
            written++;
            await waitUntil(
              async () => {
                const held = await t.store.get(
                  'SELECT 1 AS yes FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))'
                );
                return written === 2 || held !== undefined;
              },
              { what: 'the other settlement' }
            );
          }
          return result;
        });
        const ended = await Promise.allSettled(
          jobs.map(job =>
            t.services.queue.fail(job.id, job.leaseToken, {
              error: 'red',
              retryable: false,
              checkRuns: [target, red],
            })
          )
        );
        mock.restoreAll();
        assert.deepEqual(
          ended.map(one => one.status),
          ['fulfilled', 'fulfilled']
        );
        assert.equal(written, 2);
      });

      it('reads rows again only by their key or id, whatever the statistics say', async () => {
        await t.cleanup();
        await start({ migrate: false });
        await t.store.exec(
          `ALTER TABLE check_history SET (autovacuum_enabled=false);
           ALTER TABLE jobs SET (autovacuum_enabled=false)`
        );
        // The statistics of jobs know many of another project, none of this one.
        const other = await createProject(t.services, 'other');
        const seed = await t.services.queue.enqueue(
          { project: other.id, title: 'other', prompt: 'edit' },
          { by: 'person:a' }
        );
        await t.store.run("UPDATE jobs SET state='succeeded' WHERE id=?", [
          seed.id,
        ]);
        await t.store.run(
          `INSERT INTO jobs SELECT (jsonb_populate_record(j,jsonb_build_object('id','other-'||r))).*
           FROM jobs j, generate_series(1,2000) AS s(r) WHERE j.id=?`,
          [seed.id]
        );
        // What deleting many rows can leave: analyzed as empty, with its pages.
        await t.store.run(
          `INSERT INTO check_history(project_id,item,run,test,kind,name,folder,node,branch,event,landed,at,result)
           SELECT ?,'gone','run-'||r,'','local','gone','','n','main','',1,0,'passed'
           FROM generate_series(1,20000) AS s(r)`,
          [project.id]
        );
        await t.store.exec(
          'DELETE FROM check_history; ANALYZE check_history; ANALYZE jobs'
        );

        /** @type {Map<string,{plan:any,params?:any[]}>} */
        const plans = new Map();
        const { all, run } = t.store;
        /** @param {(sql:string,params?:any[])=>Promise<any>} send
         * @returns {(sql:string,params?:any[])=>Promise<any>} It, which first
         * notes the plan of a statement, in the transaction that runs it */
        const explained = send => async (sql, params) => {
          if (/\bcheck_history\b/.test(sql) && !sql.startsWith('INSERT')) {
            const [row] = await all(`EXPLAIN (FORMAT JSON) ${sql}`, params);
            plans.set(sql, { plan: row['QUERY PLAN'][0].Plan, params });
          }
          const result = await send(sql, params);
          return result;
        };
        t.store.all = explained(all);
        t.store.run = explained(run);
        // A red and then green commit, often enough that the cleanup deletes.
        await landed(commit('a'), [ran(0), red]);
        for (let n = 0; n < 4; n++) {
          await landed(commit('a'), [ran(0), ran(1, { compact: report(3) })]);
        }
        const { checkHistory } = t.services;
        await checkHistory.prune(0);
        const failed = await work();
        await t.services.queue.fail(failed.id, failed.leaseToken, {
          error: 'red',
          retryable: false,
          checkRuns: [red],
        });
        await checkHistory.overview(project);
        await checkHistory.explain(project, [failed.id]);
        t.store.all = all;
        t.store.run = run;

        /** @param {any} node - Of a plan
         * @returns {any[]} It and all below it */
        const nodes = node => [node, ...(node.Plans ?? []).flatMap(nodes)];
        let joins = 0;
        for (const [sql, { plan }] of plans) {
          const text = `${sql}\n${JSON.stringify(plan, null, 1)}`;
          const parts = nodes(plan);
          joins += Number(
            parts.some(part => /Join|Loop/.test(part['Node Type']))
          );
          // A merge join reads each side once, but not one of check_history.
          assert.ok(
            !parts.some(
              part =>
                part['Node Type'] === 'Merge Join' &&
                !part['Merge Cond'].includes('job_id')
            ),
            text
          );
          // The second part of a nested loop is read again for each row.
          const repeated = parts
            .filter(part => part['Node Type'] === 'Nested Loop')
            .flatMap(part => nodes(part.Plans[1]))
            .filter(part => part['Relation Name'] === 'check_history');
          for (const scan of repeated) {
            assert.match(scan['Index Cond'] ?? '', /item.*run/, text);
          }
          // Nor are jobs looked for by their project.
          for (const scan of parts) {
            if (scan['Relation Name'] === 'jobs') {
              assert.doesNotMatch(scan['Index Cond'] ?? '', /project_id/, text);
            }
          }
          // A single row is not looked for by its date.
          if (sql.includes(' AND test=? AND ')) {
            assert.ok(
              !parts.some(part => part['Index Name'] === 'check_history_at'),
              text
            );
          }
        }
        assert.equal(joins, 6);
        // With good statistics, workers can share the look-up of those jobs.
        const [stopped] = [...plans].filter(([sql]) =>
          sql.includes('WITH failed')
        );
        await t.store.run(
          `INSERT INTO check_history(project_id,item,run,test,kind,name,folder,job_id,node,branch,event,landed,at,result)
           SELECT ?,'many','run-'||r,'','local','many','','other-'||(r%2000+1),'n','','',0,?,'failed'
           FROM generate_series(1,20000) AS s(r)`,
          [project.id, t.clock.now()]
        );
        await t.store.exec('ANALYZE check_history; ANALYZE jobs');
        await t.store.tx(async () => {
          await t.store.exec(
            `SET LOCAL parallel_setup_cost=0; SET LOCAL parallel_tuple_cost=0;
             SET LOCAL min_parallel_table_scan_size=0; SET LOCAL min_parallel_index_scan_size=0;
             SET LOCAL max_parallel_workers_per_gather=2`
          );
          const [row] = await t.store.all(
            `EXPLAIN (FORMAT JSON) ${stopped[0]}`,
            stopped[1].params
          );
          const [{ Plan: plan }] = row['QUERY PLAN'];
          const shared = nodes(plan)
            .filter(part => part['Node Type'].startsWith('Gather'))
            .flatMap(nodes)
            .filter(part => part['Relation Name'] === 'jobs');
          assert.deepEqual(
            shared.map(part => part.Alias).toSorted(),
            ['j', 'r', 'w'],
            JSON.stringify(plan, null, 1)
          );
        });
        // A longer transaction has its planner back afterwards.
        await t.store.tx(async () => {
          await byHashJoin(t.store, () => t.store.all('SELECT 1'));
          const settings = await t.store.all(
            "SELECT setting FROM pg_settings WHERE name IN ('enable_nestloop','enable_mergejoin')"
          );
          assert.deepEqual(
            settings.map(row => row.setting),
            ['on', 'on']
          );
        });
        assert.deepEqual(lines, []);
      });
    }

    it('is cleaned up with the other shared tables', async () => {
      await landed(commit('a'), [ran(0)]);
      t.clock.advance(91 * DAY);
      /** @type {any[]} */
      const actions = [];
      const pass = /** @type {any} */ ({
        services: t.services,
        now: t.clock.now(),
        apply: true,
        record: (/** @type {any} */ action) => actions.push(action),
      });
      const settings = await t.services.settings.get('janitor');
      const pruned = await pruneTables(pass, settings);
      assert.equal(pruned.checkHistory, 2);
      const found = await rows();
      assert.deepEqual(found, []);
      const note = actions.find(action => action.what === 'checkHistory')?.note;
      assert.match(note, /older than 90d/);
    });
  });
}
