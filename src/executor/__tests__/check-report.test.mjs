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

/** @param {string} body - Elements and comments
 * @param {{fail?:number,code?:number}} [run] - Node's failure total and exit
 * @returns {reports.Tests|undefined} What the Node reader makes of it */
function readNode(body, { fail = 0, code = Number(fail > 0) } = {}) {
  const tests = body.split('<testcase').length - 1;
  const passing = tests - fail;
  const totals = {
    tests,
    pass: passing,
    fail,
    cancelled: 0,
    skipped: 0,
    todo: 0,
  };
  const end = Object.entries({ ...totals, duration_ms: 1 })
    .map(([key, value]) => `<!-- ${key} ${value} -->`)
    .join('');
  return reports.readTests(
    `<?xml version="1.0"?>\n<testsuites>${body}${end}</testsuites>\n`,
    'node',
    code,
    { cwd: '.', mask: String }
  );
}

const leaf = (/** @type {string} */ name, inner = '', classname = 'test') =>
  `<testcase name="${name}" classname="${classname}" file="a.js">${inner}</testcase>`;
const oops = '<failure type="testCodeFailure" message="oops"/>';
const suite = (
  /** @type {string} */ name,
  /** @type {number[]} */ [tests, failures, skipped],
  /** @type {string} */ inner
) =>
  `<testsuite name="${name}" tests="${tests}" failures="${failures}" skipped="${skipped}" errors="0">${inner}</testsuite>`;

it('reads what Node writes for nested suites, skips and todos', () => {
  const todo = leaf('later', `<skipped type="todo" message="true"/>${oops}`);
  const inner = suite('inner', [2, 1, 0], leaf('a') + leaf('b', oops));
  const outer = suite('outer', [3, 2, 1], inner + todo + leaf('c'));
  assert.deepEqual(
    readNode(outer + leaf('empty suite'), { fail: 1 })?.map(t => t.status),
    ['passed', 'failed', 'skipped', 'passed', 'passed']
  );
});

it('keeps Node identities across Node versions', () => {
  const older = readNode(suite('s', [1, 0, 0], leaf('a', '', 'test')));
  assert.equal(older?.length, 1);
  assert.deepEqual(older, readNode(suite('s', [1, 0, 0], leaf('a', '', 's'))));
});

for (const [why, body, fail] of /** @type {const} */ ([
  ['a failure Node only counts', leaf('old', oops), 2],
  [
    'a late crash or missed coverage',
    `${leaf('old', oops)}<!-- Error: 83% line coverage does not meet threshold of 100%. -->`,
    1,
  ],
  [
    'a suite count that its children contradict',
    suite('s', [1, 1, 0], leaf('old', oops) + leaf('a')),
    1,
  ],
])) {
  it(`refuses ${why}`, () => assert.equal(readNode(body, { fail }), undefined));
}

const one = '<testsuite><testcase file="a" name="one"/></testsuite>';
for (const [why, input] of /** @type {const} */ ([
  ['a second document', one + one.replace('one', 'two')],
  ['a document type in any case', `<!doctype x>${one}`],
  ['text after the root', `${one}done`],
  ['a repeated attribute', one.replace('file="a"', 'file="a" file="b"')],
  ['an unknown reference', one.replace('one', '&one;')],
  ['a bare ampersand', one.replace('one', 'a&b')],
  ['a character out of range', one.replace('one', '&#99999999;')],
  ['a test GoogleTest did not run', one.replace('/>', ' status="notrun"/>')],
  ['a large unterminated tag', `<a${' '.repeat(4_000_000)}x`],
])) {
  it(`refuses ${why}`, () => assert.equal(read(input, 0), undefined));
}

it('resolves references and accepts a declaration and a byte order mark', () => {
  const input = `\uFEFF<?xml version="1.0"?>\n${one.replace('one', 'a &lt;&#38;&#x3e; b')}\n<!-- end -->\n`;
  assert.equal(read(input, 0)?.[0].name, 'a <&> b');
});
