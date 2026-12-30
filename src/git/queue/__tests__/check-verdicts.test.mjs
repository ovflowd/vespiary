/** @import { CheckRun } from '#executor/check-report.mjs' */
/** @import { Lab } from './queue-lab.mjs' */
/** @import { TestServices } from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { it } from 'node:test';

import { compactTests } from '#executor/check-report.mjs';
import { labelsOf } from '#services/check-labels.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import { entriesOf, filesAt, lab, settle, submitAll } from './queue-lab.mjs';

const argv = ['npm', 'test'];
const checkReaders = [{ command: argv, reader: 'node' }];
/** @param {string} letter
 * @returns {string} */
const red = letter => `1-${letter.repeat(64)}`;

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
  command: JSON.stringify(argv),
  commandId: hash('sha256', JSON.stringify(argv)),
  index: 0,
  code,
  reason: 'exit',
  durationMs: 5000,
  ...extra,
});

/** @param {TestServices} t - Services
 * @param {string|undefined} candidate - What the queue judged
 * @returns {Promise<string[]>} What is kept of it and of its target */
async function kept(t, candidate) {
  const rows = await t.store.all(
    "SELECT sha,result,landed FROM check_history WHERE test='' ORDER BY landed"
  );
  return rows.map(
    row =>
      `${row.sha === candidate ? 'change' : 'target'} ${row.result} ${row.landed}`
  );
}
/** @param {Lab} repo - Queue
 * @param {string} ref - Tested commit
 * @returns {Promise<boolean>} Whether it holds the change */
const isChange = async (repo, ref) => {
  const files = await filesAt(repo, ref);
  return files.includes('a');
};

for (const driver of DRIVERS) {
  it(`what the queue refused is no pass, whatever was measured (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, { checks: [argv] });
    repo.hooks.checkRuns = [ran(0)];
    repo.hooks.check = async ref => {
      const change = await isChange(repo, ref);
      return red(change ? '2' : '1');
    };
    const ids = await submitAll(repo, ['a']);
    const { entry } = await repo.drain(ids.a);
    assert.match(String(entry.reason), /^New failures in checks 1$/);
    const rows = await kept(t, entry.candidate);
    assert.deepEqual(rows, ['change unclear 0', 'target unclear 1']);
  });

  it(`a change that lost a test in its retry failed (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, { checks: [argv], checkReaders });
    repo.hooks.check = async ref => {
      const change = await isChange(repo, ref);
      repo.hooks.checkRuns = change
        ? [
            ran(1, { state: 'retry', compact: report(3, [1]) }),
            ran(0, { state: 'blocked', compact: report(2) }),
          ]
        : [ran(0, { state: 'target', compact: report(3) })];
      return 'ok';
    };
    const ids = await submitAll(repo, ['a']);
    const { entry } = await repo.drain(ids.a);
    assert.match(String(entry.reason), /incomplete test report/);
    const rows = await kept(t, entry.candidate);
    assert.deepEqual(rows, ['change failed 0', 'target passed 1']);
  });

  it(`stops a change only by what the target does not have (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const lint = ['npm', 'run', 'lint'];
    const repo = await lab(t, { checks: [argv, lint], checkReaders });
    repo.hooks.check = async (_, job) => {
      const change = Boolean(job.metadata.comparison?.checkBase);
      repo.hooks.checkRuns = [
        ran(1, {
          state: change ? 'inherited' : 'target',
          compact: report(3, [1]),
        }),
        ran(Number(change), {
          index: 1,
          command: JSON.stringify(lint),
          commandId: hash('sha256', JSON.stringify(lint)),
        }),
      ];
      return [red('b'), change ? red('c') : 'ok'];
    };
    const ids = await submitAll(repo, ['a']);
    const { entry } = await repo.drain(ids.a);
    assert.match(String(entry.reason), /^New failures in checks 2/);
    const found = await t.services.checkHistory.overview(repo.p);
    assert.deepEqual(
      found.map(step => [
        step.name,
        step.stopped,
        step.changes.map(change => change.jobId),
      ]),
      [
        ['npm run lint', 1, [ids.a]],
        ['npm test', 0, []],
      ]
    );
  });

  it(`with test reports, only the member that broke a batch is stopped (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, {
      checks: [argv],
      checkReaders,
      batchSize: 3,
      batchWaitSeconds: 0,
    });
    repo.hooks.check = async (ref, job) => {
      const files = await filesAt(repo, ref);
      const change = Boolean(job.metadata.comparison?.checkBase);
      const bad = files.includes('b');
      repo.hooks.checkRuns = [
        ran(Number(bad), {
          ...(!change && { state: 'target' }),
          ...(change && bad && { state: 'blocked' }),
          compact: report(3, bad ? [1] : []),
        }),
      ];
      return bad ? red('b') : 'ok';
    };
    const ids = await submitAll(repo, ['a', 'b', 'c']);
    await settle(repo, async () => {
      const entries = await entriesOf(repo);
      return Object.values(ids).every(id =>
        ['landed', 'failed'].includes(String(entries.get(id)?.state))
      );
    });
    const [step] = await t.services.checkHistory.overview(repo.p);
    assert.deepEqual(
      step.changes.map(change => change.jobId),
      [ids.b]
    );
  });

  it(`a check that a change cannot start any more failed (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, { checks: [argv] });
    repo.hooks.check = async ref => {
      const change = await isChange(repo, ref);
      repo.hooks.checkRuns = [ran(change ? 1 : 0)];
      return change ? `127-${'c'.repeat(64)}` : 'ok';
    };
    const ids = await submitAll(repo, ['a']);
    const { entry } = await repo.drain(ids.a);
    assert.match(String(entry.reason), /^The target can run checks 1/);
    const rows = await kept(t, entry.candidate);
    assert.deepEqual(rows, ['change failed 0', 'target passed 1']);
  });
}

it('a check that is red on every commit is no flake, also with one beside it', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks: [argv], checkReaders });
  repo.hooks.check = async (_, job) => {
    repo.hooks.checkRuns = job.metadata.comparison?.checkBase
      ? [
          ran(1, { state: 'retry', compact: report(3, [0, 1]) }),
          ran(1, { state: 'flaky', compact: report(3, [0]) }),
        ]
      : [ran(1, { state: 'target', compact: report(3, [0]) })];
    return red('b');
  };
  await addOwner(t, 'owner');
  for (const name of ['a', 'b']) {
    const ids = await submitAll(repo, [name]);
    const find = async () => {
      const entries = await entriesOf(repo);
      const found = entries.get(ids[name]);
      assert.ok(found);
      return found;
    };
    await settle(repo, async () => {
      const { state } = await find();
      return state === 'needs decision';
    });
    const { id, candidate, base: expected } = await find();
    await control(
      repo.ctx,
      { action: 'approve', id, candidate, expected },
      'person:owner',
      true
    );
    const { entry } = await repo.drain(ids[name]);
    assert.equal(entry.state, 'landed', entry.reason);
    t.clock.advance(60_000);
  }
  const [step] = await t.services.checkHistory.summary(repo.p.id);
  assert.deepEqual([step.runs, step.failed, step.flaky], [4, 4, 0]);
  const runs = await t.services.checkHistory.runsOf(repo.p.id, step.item);
  const labels = labelsOf(runs, { now: t.clock.now(), slowMs: 300_000 });
  assert.deepEqual(labels, []);
});
