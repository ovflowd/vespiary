import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  authorOf,
  describe,
  missText,
  needsOf,
  proofOf,
} from '../check-rules.mjs';

const rule = {
  status: 'draft',
  match: ['src/**'],
  selects: ['unit'],
  count: 1,
  omitted: 0,
  required: { probes: 6 },
  missing: { probes: 4, jobs: 1, failures: 3 },
  probes: 2,
  misses: [],
};

it('leaves out what is empty', () => {
  assert.deepEqual(describe(rule), [
    'For changes in src/** (1 file), run unit.',
  ]);
  assert.equal(proofOf(rule), '');
  const complete = { probes: 0, jobs: 0, failures: 0 };
  assert.deepEqual(needsOf({ ...rule, missing: complete }), []);
});

it('says what a rule skips and guards', () => {
  const lines = describe({
    ...rule,
    except: ['src/a.mjs'],
    narrow: { files: ['test/*.mjs'] },
    guards: ['numbering'],
    omitted: 1,
    omittedTests: 12,
  });
  assert.deepEqual(lines, [
    'For changes in src/** except src/a.mjs (1 file), run unit, only for test/*.mjs.',
    'Skips 1 check and 12 test files.',
    'New files continue the numbering.',
  ]);
});

it('warns about unclear changes and names who and what', () => {
  const text = proofOf({
    ...rule,
    unclear: 3,
    lastProof: { job: 'j', state: 'paused' },
  });
  assert.match(text, /3 changes stayed unclear.*wrongly skips can look like/);
  assert.equal(authorOf('person:Ana'), 'Ana');
  assert.equal(authorOf('token:ci'), 'ci');
  assert.equal(
    missText({ check: 'unit', at: 'src/a.mjs:7' }),
    'Missed a failure in unit after a change at src/a.mjs:7'
  );
});

it('counts missing probes as the failures they will be', () => {
  assert.deepEqual(needsOf(rule), ['4 more probes', '1 more finished job']);
  const [last] = needsOf({
    ...rule,
    missing: { probes: 0, jobs: 0, failures: 2 },
  });
  assert.match(last, /^2 more jobs where a check fails/);
});

const missed = {
  file: 'src/b.mjs',
  line: 7,
  from: '===',
  to: '!==',
  checks: ['unit'],
};
for (const [state, more, expected] of /** @type {const} */ ([
  ['running', {}, /^2 of 6 probes done\. A proof job is waiting or running\.$/],
  ['passed', {}, /^2 of 6 probes done\. The next one goes on from there\.$/],
  ['paused', { unnoticed: 1 }, /reached its limit\. The next one goes on/],
  ['paused', { caught: 0 }, /finished no change in time.*time limit\.$/],
  ['short', {}, /no more lines to change\.$/],
  ['leftover', {}, /left other files behind.*goes on/],
  ['unclean', { failed: ['unit'] }, /unit already failed without a change/],
  ['unclean', { failed: [] }, /the checks change files/],
  ['unclean', { failed: ['unit'], late: true }, /unit passed at the start/],
  ['missed', { missed }, /=== changed to !== in src\/b\.mjs:7, unit failed/],
  ['ended', {}, /without a result/],
])) {
  it(`describes a proof that ended as ${state} ${Object.keys(more)}`, () => {
    const misses = state === 'missed' ? [{ check: 'unit' }] : [];
    const text = proofOf({
      ...rule,
      misses,
      lastProof: { job: 'j', state, ...more },
    });
    assert.match(text, expected);
    assert.equal(text.startsWith('2 of 6'), state !== 'missed');
  });
}
