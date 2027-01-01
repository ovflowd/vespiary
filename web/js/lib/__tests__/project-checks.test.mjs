/** @import { CheckOverview, KnownCheck, ShownTest } from '../../check-types.d.ts' */

import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { it } from 'node:test';

import { compactTests } from '#executor/check-report.mjs';

import {
  checkJobOf,
  failedRuns,
  notesOnEntry,
  notesOnRuns,
  reasonsOf,
  summaryOf,
  testLine,
} from '../project-checks.mjs';

const MINUTE = 60_000;
/** @param {string} name
 * @returns {string} */
const idOf = name => hash('sha256', name);

/** @param {Partial<ShownTest>} [more]
 * @returns {ShownTest} */
const test = more => ({
  id: idOf('x'),
  name: 'adds up',
  folder: '',
  labels: ['flaky'],
  failed: 0,
  flaky: 2,
  longestMs: null,
  ...more,
});
/** @param {Partial<KnownCheck>} [more]
 * @returns {KnownCheck} */
const known = more => ({
  id: 'unit',
  name: 'npm test',
  labels: [],
  flaky: 0,
  usualMs: 12 * MINUTE,
  tests: [],
  ...more,
});
/** @param {Partial<CheckOverview>} [more]
 * @returns {string} */
const line = more =>
  summaryOf({
    ...known(),
    kind: 'local',
    share: null,
    failed: 0,
    unclear: 0,
    silent: [],
    stopped: 0,
    runs: [],
    changes: [],
    ...more,
  });
/** @param {string} letters - A result each: p, f, x or u
 * @returns {CheckOverview['runs']} */
const runs = letters =>
  Array.from(letters, letter => ({
    at: 1,
    branch: 'main',
    result: /** @type {const} */ ({
      p: 'passed',
      f: 'failed',
      x: 'flaky',
      u: 'unclear',
    })[/** @type {'p'|'f'|'x'|'u'} */ (letter)],
    durationMs: null,
    jobId: null,
    url: null,
    satellite: false,
  }));

/** @param {number} commits
 * @param {string|null} [branch]
 * @returns {CheckOverview['silent'][number]} */
const quiet = (commits, branch = null) => ({ branch, commits });
/** The report of a real node.
 * @param {string[]} failed - Tests that failed beside one that passed
 * @returns {ReturnType<typeof compactTests>} */
const report = failed =>
  compactTests(
    ['green', ...failed].map(name => ({
      id: idOf(name),
      file: 'a.test.mjs',
      name,
      status: name === 'green' ? 'passed' : 'failed',
      ...(name !== 'green' && { message: 'f'.repeat(64) }),
    }))
  );

/** @param {string[]|undefined} failed - Tests that failed, if its report names them
 * @param {object} [more]
 * @returns {any} A red check as a node measured it */
const red = (failed, more) => ({
  index: 0,
  commandId: 'unit',
  code: 1,
  reason: 'exit',
  ...(failed && { compact: report(failed) }),
  ...more,
});
/** @param {KnownCheck[]} checks
 * @param {any[]} list
 * @returns {string[]} The notes, each with its labels */
const notes = (checks, list) =>
  notesOnRuns({ checks, failures: [] }, list).map(
    ({ labels, text }) => `${labels.join()}: ${text}`
  );

it('says in one line how a check does', () => {
  const share = { passed: 22, of: 24 };
  assert.equal(
    line({ share, usualMs: 4 * MINUTE + 9000, stopped: 3 }),
    'Passed 22 of the last 24, usually 4 min. Stopped 3 changes.'
  );
  assert.equal(line({ share, usualMs: null }), 'Passed 22 of the last 24.');
  assert.match(line({ share, usualMs: 38_400 }), /usually 38 s\./);
  assert.match(line({ share, usualMs: 200 }), /usually 1 s\./);
  assert.equal(line({ stopped: 1 }), 'Stopped 1 change.');
});

it('says of few runs only that they are few, and of one that it failed', () => {
  assert.equal(line({ runs: runs('ppf') }), '3 runs so far.');
  assert.equal(line({ runs: runs('p') }), '1 run so far.');
  assert.equal(line({ runs: runs('f') }), '1 run so far, it failed.');
  // One without a result is no run.
  assert.equal(
    line({ runs: runs('uf'), unclear: 1 }),
    '1 run so far, it failed. 1 without a result.'
  );
  assert.equal(line({ runs: runs('u'), unclear: 1 }), '1 without a result.');
});

it('says first that the newest runs ended without a result', () => {
  const share = { passed: 24, of: 24 };
  assert.equal(
    line({ share, usualMs: MINUTE, unclear: 5, silent: [quiet(5)] }),
    'The last 5 runs ended without a result. Passed 24 of the last 24, usually 1 min.'
  );
  assert.match(
    line({ share, unclear: 7, silent: [quiet(5)] }),
    /^The last 5 runs .* 2 more without a result\.$/
  );
});

it('names the branch if a check is silent on one of several', () => {
  const share = { passed: 10, of: 10 };
  assert.equal(
    line({ share, usualMs: null, unclear: 10, silent: [quiet(10, 'main')] }),
    'The last 10 runs on main ended without a result. Passed 10 of the last 10.'
  );
  assert.equal(
    line({ unclear: 9, silent: [quiet(3, 'main'), quiet(4, 'next')] }),
    'The last runs on 2 branches ended without a result. 2 more without a result.'
  );
});

it('says why a check has its labels', () => {
  const check = known({ labels: ['flaky', 'slow'], flaky: 2 });
  assert.equal(
    reasonsOf(/** @type {any} */ (check)),
    'This check passed and failed on the same commit, on 2 commits. It usually takes 12 min.'
  );
});

it('looks at the tests that failed before it calls a failure chance', () => {
  const flaky = known({ labels: ['flaky'], flaky: 3, tests: [test()] });
  const own = 'flaky: The test “adds up” also failed by chance on 2 commits.';
  assert.deepEqual(notes([flaky], [red(['x'])]), [own]);
  /** @param {string[]} ids
   * @returns {string[]} */
  const more = ids => notes([flaky], [red(ids)]);
  assert.deepEqual(more(['y', 'x']), [`${own} Another test failed too.`]);
  assert.deepEqual(more(['y', 'x', 'z']), [`${own} Other tests failed too.`]);
  assert.deepEqual(notes([flaky], [red(['y'])]), [], 'another test failed');
  const unnamed = ['flaky: This check also failed by chance on 3 commits.'];
  assert.deepEqual(notes([flaky], [red(undefined)]), unnamed);
  // An older node lists every test.
  const tests = [
    { id: idOf('x'), status: 'passed' },
    { id: idOf('y'), status: 'failed' },
  ];
  assert.deepEqual(notes([flaky], [red(undefined, { tests })]), []);
  tests[0].status = 'failed';
  assert.deepEqual(notes([flaky], [red(undefined, { tests })]), [
    `${own} Another test failed too.`,
  ]);
});

it('says nothing of others if every test that failed is flaky', () => {
  const tests = [test(), test({ id: idOf('z'), name: 'sorts' })];
  const check = known({ labels: ['flaky'], flaky: 3, tests });
  assert.deepEqual(notes([check], [red(['z', 'x'])]), [
    'flaky: The test “adds up” also failed by chance on 2 commits.',
  ]);
});

it('says what happened to a test, and no printed time as an exact one', () => {
  const long = test({ failed: 1, flaky: 0, longestMs: 90_000 });
  assert.equal(testLine(long), 'failed on 1 commit, took up to 1 min 30 s');
  assert.equal(
    testLine({ ...long, seen: true }),
    'failed on 1 commit, took up to about 1 min 30 s'
  );
  assert.equal(
    testLine(test({ failed: 0, flaky: 2 })),
    'passed and failed on the same commit, on 2 commits'
  );
});

it('explains no failure with a slow check or test', () => {
  const slow = known({
    labels: ['slow'],
    tests: [
      test({ id: idOf('s'), labels: ['slow'], longestMs: 41_000 }),
      test(),
    ],
  });
  assert.deepEqual(notes([slow], [red(undefined)]), []);
  assert.deepEqual(notes([slow], [red(['s'])]), []);
  assert.deepEqual(notes([slow], [red(['s', 'x'])]), [
    'flaky: The test “adds up” also failed by chance on 2 commits. Another test failed too.',
  ]);
  const both = known({ labels: ['flaky', 'slow', 'breaks'], flaky: 2 });
  assert.deepEqual(notes([both], [red(undefined)]), [
    'flaky,breaks: This check also failed by chance on 2 commits.',
  ]);
  // That it breaks often is true whichever test failed.
  assert.deepEqual(notes([both], [red(['y'])]), [
    'breaks: This check broke with at least three different changes lately.',
  ]);
});

it('names the check where several failed', () => {
  const checks = ['unit', 'e2e'].map(id =>
    known({ id, name: `npm run ${id}`, labels: ['flaky'], flaky: 2 })
  );
  const both = [red(undefined), red(undefined, { index: 1, commandId: 'e2e' })];
  assert.deepEqual(notes(checks, both), [
    'flaky: The check “npm run unit” also failed by chance on 2 commits.',
    'flaky: The check “npm run e2e” also failed by chance on 2 commits.',
  ]);
  assert.match(notes([checks[0]], both)[0], /The check “npm run unit”/);
  const long = known({ name: 'x'.repeat(300), labels: ['breaks'] });
  const [note] = notes([long], [...both, red(undefined, { index: 2 })]);
  assert.ok(note.length < 160, note);
});

it('has something to say only of checks that were red in the end', () => {
  const ended = [
    red(['x'], { state: 'target' }),
    red(['x'], { index: 1, state: 'inherited' }),
    red(undefined, { index: 2, code: null, reason: 'timeout' }),
    red(undefined, { index: 3, reason: 'cancelled' }),
    red(['x'], { index: 4, state: 'retry' }),
    red(undefined, { index: 4, code: 0, state: 'flaky' }),
    // Red in the first round, repaired in the second.
    red(['x'], { index: 5, gateRound: 1 }),
    red(undefined, { index: 5, gateRound: 2, code: 0 }),
  ];
  assert.deepEqual(failedRuns(ended), []);
  const again = red(['x'], { index: 6, state: 'blocked' });
  assert.deepEqual(failedRuns([...ended, red(['x'], { index: 6 }), again]), [
    again,
  ]);
  for (const nothing of [undefined, null, 'x', [null]]) {
    assert.deepEqual(failedRuns(nothing), []);
  }
});

it('finds what is known about an entry by the job that ran its checks', () => {
  const entry = { state: 'failed', checks: ['j_target', 'j_change'] };
  assert.deepEqual(checkJobOf(entry), ['j_change']);
  assert.deepEqual(checkJobOf({ ...entry, state: 'landed' }), []);
  assert.deepEqual(checkJobOf({ state: 'failed' }), []);
  const checks = [
    known({ labels: ['flaky'], flaky: 3, tests: [test()] }),
    known({ id: 'lint', name: 'lint', labels: ['flaky'], flaky: 2 }),
  ];
  /** @param {[string,string,string[]|null][]} failures
   * @returns {string[]} */
  const texts = failures =>
    notesOnEntry(
      {
        checks,
        failures: failures.map(([jobId, check, tests]) => ({
          jobId,
          check,
          tests,
        })),
      },
      entry
    ).map(note => note.text);
  assert.deepEqual(texts([['j_target', 'unit', null]]), []);
  assert.deepEqual(texts([['j_change', 'unit', [idOf('y')]]]), []);
  assert.deepEqual(texts([['j_change', 'unit', null]]), [
    'This check also failed by chance on 3 commits.',
  ]);
  assert.deepEqual(
    texts([
      ['j_change', 'other', null],
      ['j_change', 'unit', [idOf('x')]],
      ['j_change', 'lint', null],
    ]),
    [
      'The test “adds up” also failed by chance on 2 commits.',
      'The check “lint” also failed by chance on 2 commits.',
    ]
  );
  // Too many failed to store them all.
  assert.deepEqual(texts([['j_change', 'unit', []]]), []);
  checks[0].labels = ['flaky', 'breaks'];
  assert.deepEqual(texts([['j_change', 'unit', []]]), [
    'This check broke with at least three different changes lately.',
  ]);
  assert.deepEqual(notesOnEntry(null, entry), []);
});
