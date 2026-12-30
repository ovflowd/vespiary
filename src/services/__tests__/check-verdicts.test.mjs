/** @import { CheckRun } from '#executor/check-report.mjs' */
/** @import { Job, Project } from '../types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { compactTests } from '#executor/check-report.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { labelsOf } from '../check-labels.mjs';

const unit = ['npm', 'test'];
const RED = `1-${'b'.repeat(64)}`;
const UNABLE = `127-${'c'.repeat(64)}`;
/** @param {number} n
 * @returns {string} */
const commit = n => String(n).padStart(40, '0');
/** @param {string[]} argv
 * @returns {string} */
const idOf = argv => hash('sha256', JSON.stringify(argv));

/** @param {number} count - Tests
 * @param {number[]} [bad] - Which of them fail
 * @returns {CheckRun['compact']} */
const report = (count, bad = []) =>
  compactTests(
    Array.from({ length: count }, (_, n) => ({
      id: hash('sha256', `test ${n}`),
      file: `test/${n}.test.mjs`,
      name: `case ${n}`,
      status: /** @type {'failed'|'passed'} */ (
        bad.includes(n) ? 'failed' : 'passed'
      ),
      ...(bad.includes(n) && { message: 'f'.repeat(64) }),
    }))
  );

/** @param {number} code - How the command ended
 * @param {Partial<CheckRun>} [extra] - What else is known
 * @returns {CheckRun} */
const ran = (code, extra) => ({
  index: 0,
  command: JSON.stringify(unit),
  commandId: idOf(unit),
  durationMs: 1000,
  code,
  reason: 'exit',
  ...extra,
});

for (const driver of DRIVERS) {
  describe(`whose word a result is (${driver})`, () => {
    /** @type {TestServices} */
    let t;
    /** @type {Project} */
    let project;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      project = await createProject(t.services);
    });
    afterEach(() => t.cleanup());

    /** A check of the queue on a commit that lands, if it may.
     * @param {number} n - Commit
     * @param {Record<string,unknown>} metadata - What the node says
     * @param {{nodeId?:string,lands?:boolean,checks?:string[][]}} [more]
     * @returns {Promise<Job>} */
    const check = async (n, metadata, more = {}) => {
      const { nodeId = 'node', lands = true, checks = [unit] } = more;
      const sha = commit(n);
      await t.services.queue.enqueue(
        {
          project: project.id,
          title: 'Check',
          prompt: 'checks',
          mode: 'ro',
          baseRef: sha,
          metadata: { checks },
        },
        { by: 'merge-queue' }
      );
      const job = await t.services.queue.lease({ nodeId });
      assert.ok(job);
      t.clock.advance(1000);
      const done = await t.services.queue.complete(job.id, job.leaseToken, {
        metadata: { baseCommit: sha, ...metadata },
      });
      if (lands) {
        await t.services.checkHistory.countLanded(done, 'main', [sha]);
      }
      return done;
    };
    /** @param {number} [n] - Only of this commit
     * @returns {Promise<string[]>} */
    const steps = async n => {
      const found = await t.store.all(
        "SELECT sha,result,landed FROM check_history WHERE test='' ORDER BY at,run"
      );
      return found
        .filter(row => n === undefined || row.sha === commit(n))
        .map(row => `${row.result} ${row.landed}`);
    };
    /** @returns {Promise<string[]>} */
    const labels = async () => {
      const runs = await t.services.checkHistory.runsOf(project.id, idOf(unit));
      return labelsOf(runs, { now: t.clock.now(), slowMs: 300_000 });
    };

    it('what nobody measured is unclear, whatever the node calls itself', async () => {
      const silent = [
        { mergeReport: [RED] },
        { mergeReport: [RED], checkRuns: null },
        { mergeReport: [RED], checkRuns: [] },
        { mergeReport: ['ok'] },
        {},
      ];
      for (const [n, metadata] of silent.entries()) {
        await check(n, metadata);
        const found = await steps(n);
        assert.deepEqual(found, ['unclear 1'], JSON.stringify(metadata));
      }
    });

    it('takes no pass or failure that the verdict of the queue contradicts', async () => {
      /** @type {[Record<string,unknown>,string][]} */
      const told = [
        [{ mergeReport: ['ok'], checkRuns: [ran(0)] }, 'passed 1'],
        [{ mergeReport: [RED], checkRuns: [ran(1)] }, 'failed 1'],
        [{ mergeReport: [RED], checkRuns: [ran(0)] }, 'unclear 1'],
        [{ mergeReport: ['ok'], checkRuns: [ran(1)] }, 'unclear 1'],
        [{ checkRuns: [ran(0)] }, 'unclear 1'],
        [{ mergeReport: ['ok', 'ok'], checkRuns: [ran(0)] }, 'unclear 1'],
        [{ mergeReport: ['fine'], checkRuns: [ran(0)] }, 'unclear 1'],
        [{ mergeReport: ['fine'], checkRuns: [ran(1)] }, 'unclear 1'],
        [{ mergeReport: 'ok', checkRuns: [ran(0)] }, 'unclear 1'],
        // It ended well, without tests that the target has.
        [
          { mergeReport: ['ok'], checkRuns: [ran(0, { state: 'blocked' })] },
          'failed 1',
        ],
      ];
      for (const [n, [metadata, expected]] of told.entries()) {
        await check(n, metadata);
        const found = await steps(n);
        assert.deepEqual(found, [expected], JSON.stringify(metadata));
      }
    });

    it('a failure stays one if its retry passed with fewer tests', async () => {
      const metadata = {
        mergeReport: ['ok'],
        checkRuns: [
          ran(1, { state: 'retry', compact: report(3, [1]) }),
          ran(0, { state: 'blocked', compact: report(2) }),
        ],
      };
      await check(1, metadata, { lands: false });
      const waits = await steps();
      assert.deepEqual(waits, ['failed 0']);
      await check(2, metadata);
      const lands = await steps(2);
      assert.deepEqual(lands, ['failed 1']);
      const tests = await t.store.all(
        "SELECT name,result FROM check_history WHERE test<>'' AND landed=1"
      );
      assert.deepEqual(
        tests.map(row => [row.name, row.result]),
        [['case 1', 'failed']]
      );
    });

    it('a check that never ended with 0 is no flake', async () => {
      for (const n of [1, 2]) {
        await check(n, {
          mergeReport: [RED],
          checkRuns: [
            ran(1, { state: 'retry', compact: report(3, [0, 1]) }),
            ran(1, { state: 'flaky', compact: report(3, [0]) }),
          ],
        });
      }
      await check(3, {
        mergeReport: [RED],
        checkRuns: [ran(1, { state: 'retry' }), ran(1, { state: 'flaky' })],
      });
      const found = await steps();
      assert.deepEqual(found, ['failed 1', 'failed 1', 'failed 1']);
      const [step] = await t.services.checkHistory.summary(project.id);
      assert.deepEqual([step.failed, step.flaky], [3, 0]);
      // The test that passed the second time is one.
      assert.deepEqual(
        step.tests.map(test => [test.name, test.failed, test.flaky]),
        [
          ['case 0', 2, 0],
          ['case 1', 0, 2],
        ]
      );
      const said = await labels();
      assert.deepEqual(said, []);
    });

    it('what could not start is unclear on the branch, and a failure of a change', async () => {
      for (const code of [1, 127]) {
        const unable = { mergeReport: [UNABLE], checkRuns: [ran(code)] };
        await check(code, unable, { lands: false });
        const change = await steps(code);
        assert.deepEqual(change, ['failed 0']);
        for (const n of [code + 1, code + 2]) {
          await check(n, unable);
          await check(n, { mergeReport: ['ok'], checkRuns: [ran(0)] });
          const target = await steps(n);
          assert.deepEqual(target, ['unclear 1', 'passed 1']);
        }
      }
      await check(9, { mergeReport: [UNABLE] }, { lands: false });
      const unknown = await steps(9);
      assert.deepEqual(unknown, ['unclear 0'], 'nobody measured it');
      const said = await labels();
      assert.deepEqual(said, []);
    });

    it('an author that lost a test in a run that ended well failed', async () => {
      await t.services.projects.update(project.id, {
        providerOverrides: { mergeQueue: { checks: [unit] } },
      });
      for (const state of /** @type {const} */ (['passed', 'blocked'])) {
        await t.services.queue.enqueue(
          { project: project.id, title: 'work', prompt: 'edit' },
          { by: 'person:a' }
        );
        const job = await t.services.queue.lease({ nodeId: 'node' });
        assert.ok(job);
        await t.services.queue.fail(job.id, job.leaseToken, {
          error: 'blocked: gate failing',
          retryable: false,
          checkRuns: [ran(0, { state })],
        });
        const found = await steps();
        assert.deepEqual(found, state === 'blocked' ? ['failed 0'] : []);
      }
    });

    it('two nodes that disagree are no flake', async () => {
      const bad = { mergeReport: [RED], checkRuns: [ran(1)] };
      const good = { mergeReport: ['ok'], checkRuns: [ran(0)] };
      for (const n of [3, 4, 5]) {
        await check(n, good);
      }
      for (const n of [1, 2]) {
        await check(n, bad, { nodeId: 'one' });
        await check(n, good, { nodeId: 'other' });
      }
      const apart = await labels();
      assert.deepEqual(apart, []);
      for (const n of [1, 2]) {
        await check(n, good, { nodeId: 'one' });
      }
      const same = await labels();
      assert.deepEqual(same, ['flaky']);
    });

    it('another repository starts without results, another notation keeps them', async () => {
      const { projects } = t.services;
      const { id } = await projects.create({
        name: 'remote',
        sourceKind: 'git',
        source: 'https://github.com/acme/demo.git',
      });
      const count = async () => {
        const [{ n }] = await t.store.all(
          'SELECT COUNT(*) AS n FROM check_history'
        );
        return Number(n);
      };
      await check(1, { mergeReport: ['ok'], checkRuns: [ran(0)] });
      await t.store.run('UPDATE check_history SET project_id=?', [id]);
      await check(1, { mergeReport: ['ok'], checkRuns: [ran(0)] });
      const before = await count();
      assert.equal(before, 2);
      for (const source of [
        'git@github.com:acme/demo.git',
        'https://GitHub.com/Acme/demo/',
        'ssh://git@github.com/acme/demo',
      ]) {
        await projects.update(id, { source });
        await projects.update(id, { defaultBranch: 'main' });
        const kept = await count();
        assert.equal(kept, before, source);
      }
      // A change that is refused deletes nothing.
      await assert.rejects(
        projects.update(
          id,
          { source: 'https://github.com/acme/new.git' },
          { revision: 0 }
        )
      );
      const refused = await count();
      assert.equal(refused, before);
      await projects.update(id, { source: 'https://github.com/acme/new.git' });
      const left = await t.store.all(
        'SELECT DISTINCT project_id FROM check_history'
      );
      assert.deepEqual(
        left.map(row => row.project_id),
        [project.id]
      );
    });

    it('cuts a long command between its arguments, and masks what is left', async () => {
      const token = `ghp_${'a'.repeat(36)}`;
      const checks = Array.from({ length: 5 }, (_, n) => [
        `run${n}`,
        token,
        ...Array.from({ length: 98 }, () => 'my-secret-'.repeat(200)),
      ]);
      const runs = checks.map((argv, index) => ({
        ...ran(1),
        index,
        commandId: idOf(argv),
      }));
      const started = performance.now();
      await check(
        1,
        { mergeReport: checks.map(() => RED), checkRuns: runs },
        { checks }
      );
      const took = performance.now() - started;
      assert.ok(took < 500, `${Math.round(took)} ms`);
      const rows = await t.store.all('SELECT name FROM check_history');
      assert.equal(rows.length, 5);
      for (const { name } of rows) {
        assert.ok(name.length <= 300);
        assert.match(name, /^run\d /);
        assert.ok(!name.includes('ghp_'));
      }
      // Half of such an address looks like none.
      const login = `https://user:made-up-word@host/${'x'.repeat(9)}`;
      // Wherever the cut is, it leaves no part of a secret behind.
      for (const first of [
        ...Array.from({ length: 22 }, (_, n) =>
          'x'.repeat((n < 11 ? 230 : 1916) + 4 * n)
        ),
        `--token=${'k7Q'.repeat(660)}`,
      ]) {
        await t.store.run('DELETE FROM check_history');
        const argv = [first, ...Array.from({ length: 60 }, () => login)];
        await check(
          2,
          {
            mergeReport: [RED],
            checkRuns: [{ ...ran(1), commandId: idOf(argv) }],
          },
          { checks: [argv] }
        );
        const [{ name }] = await t.store.all('SELECT name FROM check_history');
        assert.ok(!/made-up|k7Q/.test(name), name);
      }
    });
  });
}
