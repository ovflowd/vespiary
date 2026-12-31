/** @import { CheckRun } from '#executor/check-report.mjs' */

import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { it } from 'node:test';

import { compactTests } from '#executor/check-report.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { lab, submitAll } from '../queue/__tests__/queue-lab.mjs';

const unit = ['npm', 'test'];
const lint = ['npm', 'run', 'lint'];
const checkReaders = [{ command: unit, reader: 'node' }];
/** @param {number} n
 * @returns {string} */
const testId = n => hash('sha256', `test ${n}`);

/** @param {number[]} bad - Which of three tests fail
 * @returns {CheckRun['compact']} */
const report = bad =>
  compactTests(
    [0, 1, 2].map(n => ({
      id: testId(n),
      file: `test/${n}.test.mjs`,
      name: `case ${n}`,
      status: bad.includes(n) ? 'failed' : 'passed',
      ...(bad.includes(n) && { message: 'f'.repeat(64) }),
    }))
  );
/** @param {number} index - Which check
 * @param {number} code - How it ended
 * @param {Partial<CheckRun>} [extra] - What else is known
 * @returns {CheckRun} */
const ran = (index, code, extra) => {
  const command = JSON.stringify([unit, lint][index]);
  return {
    index,
    code,
    command,
    commandId: hash('sha256', command),
    reason: 'exit',
    durationMs: 5000,
    ...extra,
  };
};
/** @param {number} failed - Tests that failed
 * @returns {NonNullable<CheckRun['seen']>} What the other check printed */
const printed = failed => ({
  format: 'node',
  ran: 9,
  failed,
  flaky: 0,
  tests: Array.from({ length: failed }, (_, n) => ({
    id: testId(n),
    file: `test/${n}.test.mjs`,
    name: `case ${n}`,
    result: 'failed',
  })),
});
/** @param {number} code
 * @param {string} [letter]
 * @returns {string} */
const print = (code, letter = 'b') =>
  code ? `${code}-${letter.repeat(64)}` : 'ok';

/** What each check does on the target, and with the change.
 * @type {Record<string,{target:CheckRun[],change:CheckRun[],results?:string[]}>} */
const CASES = {
  'all is green': {
    target: [ran(0, 0, { compact: report([]) }), ran(1, 0)],
    change: [ran(0, 0, { compact: report([]) }), ran(1, 0)],
  },
  'the check without a reader breaks': {
    target: [ran(0, 0, { compact: report([]) }), ran(1, 0)],
    change: [ran(0, 0, { compact: report([]) }), ran(1, 1)],
  },
  'it fails on the target too': {
    target: [ran(0, 0, { compact: report([]) }), ran(1, 1)],
    change: [ran(0, 0, { compact: report([]) }), ran(1, 1)],
  },
  'it fails otherwise than on the target': {
    target: [ran(0, 0, { compact: report([]) }), ran(1, 1)],
    change: [ran(0, 0, { compact: report([]) }), ran(1, 1)],
    results: ['ok', print(1, 'c')],
  },
  'a test with a report breaks': {
    target: [ran(0, 0, { compact: report([]) }), ran(1, 1)],
    change: [ran(0, 1, { compact: report([1]), state: 'blocked' }), ran(1, 1)],
  },
  'a report is too big to keep': {
    target: [ran(0, 0, { oversize: true }), ran(1, 1)],
    change: [ran(0, 0, { oversize: true }), ran(1, 1)],
  },
  'the report of the change is missing': {
    target: [ran(0, 0, { compact: report([]) }), ran(1, 1)],
    change: [ran(0, 0), ran(1, 1)],
  },
};

/** Lands one change, or not.
 * @param {(typeof DRIVERS)[number]} driver - Database
 * @param {(typeof CASES)[string]} test - What its checks do
 * @param {(run:CheckRun)=>CheckRun} more - What else the node sends
 * @returns {Promise<{verdict:unknown,names:string[]}>} How it went, and the tests that are kept */
async function land(driver, { target, change, results }, more) {
  await using t = await createTestServices({ driver });
  const repo = await lab(t, { checks: [unit, lint], checkReaders });
  /** @type {any[]} */
  const comparisons = [];
  repo.hooks.check = async (_, job) => {
    const { comparison } = job.metadata;
    comparisons.push(comparison);
    const own = comparison?.checkBase ? change : target;
    repo.hooks.checkRuns = own.map(more);
    const prints = own.map(run => print(Number(run.code)));
    return own === change ? (results ?? prints) : prints;
  };
  const ids = await submitAll(repo, ['a']);
  const { entry } = await repo.drain(ids.a);
  const { state, reason, baseline } = entry;
  const rows = await t.store.all(
    "SELECT name FROM check_history WHERE kind='seen' AND test<>''"
  );
  return {
    verdict: {
      state,
      reason,
      baseline,
      results: entry.results,
      gate: entry.gate,
      jobs: entry.checks?.length,
      comparisons: comparisons.map(({ checkBase, ...rest }) => ({
        ...rest,
        based: Boolean(checkBase),
      })),
    },
    names: rows.map(row => row.name),
  };
}

for (const driver of DRIVERS) {
  for (const [name, test] of Object.entries(CASES)) {
    it(`what was only seen changes no verdict: ${name} (${driver})`, async () => {
      const plain = await land(driver, test, run => run);
      const told = await land(driver, test, run =>
        run.index === 1 ? { ...run, seen: printed(Number(run.code)) } : run
      );
      assert.deepEqual(told.verdict, plain.verdict);
      assert.deepEqual(plain.names, []);
      assert.equal(JSON.stringify(told.verdict).includes('"seen"'), false);
      const red = test.target[1].code === 1 || test.change[1].code === 1;
      assert.equal(told.names.length > 0, red);
    });
  }
}
