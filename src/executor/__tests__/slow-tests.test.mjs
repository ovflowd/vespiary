/** @import { CheckRun, Tests } from '../check-report.mjs' */
/** @import { Slow } from '../check-evidence.mjs' */
/** @import { AgentIo, WrapperRun } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { z } from 'zod';

import { checkCommand } from '../check-command.mjs';
import {
  checkRunsSchema,
  compactTests,
  readTests,
  withoutReports,
} from '../check-report.mjs';
import { createSupervisor } from '../supervisor.mjs';

/** @param {number} n
 * @param {string} time
 * @param {string} [inner]
 * @returns {string} */
const testcase = (n, time, inner = '') =>
  `<testcase file="t/${n}.js" name="case ${n}" ${time}>${inner}</testcase>`;
/** @param {string[]} cases
 * @returns {string} */
const document = cases =>
  `<testsuites><testsuite name="s" time="999">${cases.join('')}</testsuite></testsuites>`;

/** @param {string} xml @param {'node'|'junit'} [reader] @param {number} [code]
 * @returns {{tests:Tests|undefined,slow:Slow|undefined}} */
function read(xml, reader = 'junit', code = 0) {
  /** @type {Slow|undefined} */
  let slow;
  const tests = readTests(xml, reader, code, {
    cwd: '.',
    mask: String,
    slow: found => {
      slow = found;
    },
  });
  return { tests, slow };
}

it('keeps the five slowest tests over 30 seconds', () => {
  const times = [31, 30, 45.5, 90, 33, 32, 34, 29.9];
  const cases = times.map((time, n) => testcase(n, `time="${time}"`));
  const { slow, tests } = read(document(cases));
  assert.deepEqual(
    slow?.map(({ name, durationMs }) => [name, durationMs]),
    [
      ['s / case 3', 90_000],
      ['s / case 2', 45_500],
      ['s / case 6', 34_000],
      ['s / case 4', 33_000],
      ['s / case 5', 32_000],
    ]
  );
  assert.equal(slow?.[0].id, tests?.[3].id);
  assert.equal(slow?.[0].file, 't/3.js');
  const quick = [30, 29.9, 4].map((time, n) => testcase(n, `time="${time}"`));
  assert.deepEqual(read(document(quick)).slow, []);
});

it('reads the time of Node, thousands and failed tests, and no nonsense', () => {
  const totals =
    '<!-- tests 1 --><!-- pass 1 --><!-- fail 0 --><!-- skipped 0 --><!-- cancelled 0 --><!-- todo 0 --><!-- duration_ms 2 -->';
  const one = document([testcase(1, 'time="1,031.5"')]);
  const node = one.replace('</testsuites>', `${totals}</testsuites>`);
  assert.equal(read(node, 'node').slow?.[0].durationMs, 1_031_500);
  const failing = document([
    testcase(1, 'time="60"', '<failure message="no"/>'),
  ]);
  assert.equal(read(failing, 'junit', 1).slow?.length, 1);
  for (const time of [
    'time="long"',
    'time="Infinity"',
    'time="-50"',
    'time="1e300"',
    'time="0,532"',
    'time="45,5"',
    'time="1,234"',
    'time="1,23.456"',
    '',
  ]) {
    assert.deepEqual(read(document([testcase(1, time)])).slow, [], time);
  }
  const skipped = document([testcase(1, 'time="60"', '<skipped/>')]);
  assert.deepEqual(read(skipped).slow, []);
  const cut = one.slice(0, -1);
  assert.deepEqual(read(cut), { tests: undefined, slow: undefined });
});

it('leaves what is compared alone', () => {
  const plain = document([testcase(1, ''), testcase(2, '')]);
  const timed = document([testcase(1, 'time="60"'), testcase(2, 'time="1"')]);
  assert.deepEqual(read(timed).tests, read(plain).tests);
  assert.equal(
    JSON.stringify(compactTests(read(timed).tests ?? [])),
    JSON.stringify(compactTests(read(plain).tests ?? []))
  );
});

/** @returns {CheckRun} */
const run = () => ({
  index: 0,
  command: 'test',
  durationMs: 1,
  code: 0,
  reason: 'exit',
  compact: compactTests(read(document([testcase(1, '')])).tests ?? []),
  slow: [{ id: 'a'.repeat(64), file: 'a.js', name: 'a', durationMs: 31_000 }],
});

it('reaches a primary, is dropped by an older one and leaves with the report', () => {
  assert.deepEqual(checkRunsSchema.parse([run()]), [run()]);
  // An older release reads the same list without knowing the field.
  const older = z.array(
    z
      .object({ ...checkRunsSchema.unwrap().shape, slow: z.undefined() })
      .omit({ slow: true })
  );
  const [{ slow: _, ...known }] = [run()];
  assert.deepEqual(older.parse([run()]), [known]);
  assert.deepEqual(checkRunsSchema.parse([known]), [known]);
  const [left] = withoutReports([run()]);
  assert.equal(left.slow, undefined);
  assert.equal(left.compact, undefined);
  // What a later release may send costs only the times.
  const six = { ...run(), slow: Array(6).fill(run().slow?.[0]) };
  for (const slow of [six.slow, [{}], 'long']) {
    const [taken] = checkRunsSchema.parse([{ ...run(), slow }]);
    assert.equal(taken.slow, undefined);
    assert.deepEqual(taken.compact, run().compact);
  }
});

it('gives way to the report where both do not fit', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-slow-'));
  const xml = document([testcase(1, 'time="60"')]);
  using supervisor = createSupervisor({
    cancelGraceMs: 100,
    stopFile: join(dir.path, 'stop'),
  });
  /** @param {CheckRun[]} checkRuns - Earlier runs of the job
   * @returns {Promise<CheckRun>} The next one */
  const next = async checkRuns => {
    const launch = /** @type {WrapperRun} */ (
      /** @type {unknown} */ ({
        env: { PATH: process.env.PATH },
        checkDirs: { HOME: dir.path, TMPDIR: dir.path },
        mask: { mask: String },
        checkRuns,
        spec: {
          cwd: dir.path,
          readers: ['junit'],
          checks: [
            [process.execPath, '-e', `console.log(${JSON.stringify(xml)})`],
          ],
        },
      })
    );
    const output = /** @type {AgentIo['output']} */ (
      /** @type {unknown} */ ({ write: () => true })
    );
    const { record } = await checkCommand(
      { run: launch, supervisor, output },
      0
    );
    return record;
  };
  const alone = await next([]);
  assert.equal(alone.slow?.[0].durationMs, 60_000);
  assert.ok(alone.compact);

  const { slow: _, ...plain } = alone;
  const filler = { ...run(), command: '' };
  const used = JSON.stringify([filler, plain]).length;
  filler.command = 'x'.repeat(950_000 - used - 20);
  const last = await next([filler]);
  assert.ok(last.compact, 'the report still fits');
  assert.equal(last.oversize, undefined);
  assert.equal(last.slow, undefined);
  assert.equal(filler.slow, undefined);
});
