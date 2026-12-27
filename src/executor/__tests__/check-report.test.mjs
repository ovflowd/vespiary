import assert from 'node:assert/strict';
import { it } from 'node:test';

import { mergeQueueSchema } from '#config/sections/merge-queue.mjs';

import { checkOutput } from '../check-output.mjs';
import * as reports from '../check-report.mjs';

const pass = '<testcase file="b.js" name="two"/>';
const red =
  '<testcase file="a.js" name="one"><failure message="oops"/></testcase>';
const xml = `<testsuites><testsuite name="suite">${red}${pass}</testsuite></testsuites>`;
const green = xml.replace('<failure message="oops"/>', '');

/** Parse a command result.
 * @param {string} input - XML
 * @param {number} [code] - Exit status
 * @returns {reports.Tests|undefined} Parsed cases
 */
function read(input, code = 1) {
  return reports.readTests(input, 'junit', code, { cwd: '.', mask: String });
}

it('opts in per exact argv and keeps ordinary checks unchanged', () => {
  const checks = [['npm', 'test']];
  assert.deepEqual(
    mergeQueueSchema.parse({
      checks,
      checkReaders: [{ command: checks[0], reader: 'node' }],
    }).checks,
    checks
  );
  const output = checkOutput();
  output.error(Buffer.from('stderr'));
  assert.match(output.result(1), /^1-[a-f0-9]{64}$/);
});

it('reads Node junit totals and rejects a missing end summary', () => {
  const node = xml.replace(
    '</testsuites>',
    '<!-- tests 2 --><!-- pass 1 --><!-- fail 1 --><!-- skipped 0 --><!-- cancelled 0 --><!-- todo 0 --><!-- duration_ms 2 --></testsuites>'
  );
  assert.deepEqual(
    reports.readTests(node, 'node', 1, { cwd: '.', mask: String }),
    read(xml)
  );
  assert.equal(
    reports.readTests(xml, 'node', 1, { cwd: '.', mask: String }),
    undefined
  );
});

for (const [why, input, code] of /** @type {const} */ ([
  ['cut off', xml.slice(0, -1), 1],
  ['crash', xml.replace('failure', 'error'), 1],
  ['timeout', xml.replace('failure', 'failure type="testTimeoutFailure"'), 1],
  ['unexplained exit', green, 1],
  ['duplicate', xml.replace(pass, red), 1],
  ['incomplete', xml.replace('name="suite"', 'name="suite" tests="3"'), 1],
  ['signal exit', xml, 137],
])) {
  it(`refuses ${why}`, () => assert.equal(read(input, code), undefined));
}

for (const [why, input, code] of /** @type {const} */ ([
  ['different message', xml.replace('oops', 'another'), 1],
  ['missing pass', xml.replace(pass, ''), 1],
  ['skipped pass', xml.replace('two"/>', 'two"><skipped/></testcase>'), 1],
  [
    'fewer run',
    green.replace('<testcase file="a.js" name="one"></testcase>', ''),
    0,
  ],
  ['new failure', xml.replace(pass, red.replace('one', 'new')), 1],
])) {
  it(`blocks ${why}`, () =>
    assert.equal(
      reports.judgeTests(read(xml), read(input, code))?.state,
      'blocked'
    ));
}

it('compares by file and full name, normalizes temp roots and retains old failures', () => {
  const before = read(xml.replace('oops', 'oops /tmp/vsp-ABC123/file'));
  const after = read(xml.replace('oops', 'oops /tmp/vsp-XyZ789/file'));
  assert.equal(reports.judgeTests(before, after)?.state, 'inherited');
  assert.equal(reports.judgeTests(before, read(green, 0))?.state, 'passed');
});

it('retries new failures once, never waives edited tests or lost evidence', () => {
  const base = read(green, 0);
  const first = read(xml);
  assert.equal(reports.judgeTests(base, first, undefined, [])?.state, 'retry');
  assert.equal(reports.judgeTests(base, first, base, [])?.state, 'flaky');
  assert.equal(
    reports.judgeTests(base, first, base, ['a.js'])?.state,
    'blocked'
  );
  assert.equal(reports.judgeTests(base, first, first, [])?.state, 'blocked');
  assert.equal(
    reports.judgeTests(base, first, read(green.replace(pass, ''), 0), [])
      ?.state,
    'blocked'
  );
});

it('rejects Node file-level exit evidence even with a testCodeFailure', () => {
  const crash = xml.replace(
    '<failure message="oops"/>',
    '<failure type="testCodeFailure" message="test failed">exitCode: 1, signal: null</failure>'
  );
  assert.equal(read(crash), undefined);
});

it('does not waive a newly added case even if the file is unchanged', () => {
  const added = xml.replace(pass, pass + red.replace('one', 'added'));
  assert.equal(
    reports.judgeTests(read(xml), read(added), undefined, [])?.state,
    'blocked'
  );
});

const attempt = (/** @type {string} */ tmp) =>
  reports.readTests(xml.replace('oops', `${tmp}/file`), 'junit', 1, {
    cwd: '.',
    mask: String,
    tmp,
  });

it('normalizes the private check temp directory', () => {
  assert.equal(
    reports.judgeTests(
      attempt('/scratch/job1/tmp'),
      attempt('/scratch/job2/tmp')
    ).state,
    'inherited'
  );
});
