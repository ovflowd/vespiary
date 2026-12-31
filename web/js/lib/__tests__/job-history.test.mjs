import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  arrangeJobs,
  nextSort,
  readFilters,
  SORT_OPTIONS,
} from '../job-history.mjs';

/**
 * @param {number} id - Also when it started, newest highest
 * @param {Record<string, unknown>} fields - What differs
 * @returns {any} A finished job
 */
const job = (id, fields) => ({
  id,
  startedAt: id * 1000,
  endedAt: id * 1000 + 10,
  slot: 1,
  repo: 'acme/site',
  workflow: 'CI',
  result: 'completed',
  ...fields,
});

const JOBS = [
  job(3, { slot: 2, result: 'cancelled', endedAt: 3005 }),
  job(2, { repo: 'acme/api', workflow: 'CodeQL', endedAt: 2900 }),
  job(1, { repo: null, workflow: null, result: 'ended', endedAt: 1100 }),
];

/**
 * @param {string} search - The query of the address
 * @returns {number[]} The jobs shown, by id
 */
const shown = search =>
  arrangeJobs(JOBS, readFilters(new URLSearchParams(search))).map(
    entry => entry.id
  );

describe('runner job history', () => {
  it('shows the newest first', () => {
    assert.deepEqual(shown(''), [3, 2, 1]);
  });

  it('searches the repository and workflow, whatever the case', () => {
    assert.deepEqual(shown('q=ACME%2FAPI'), [2]);
    assert.deepEqual(shown('q=codeql'), [2]);
    assert.deepEqual(shown('q=nothing'), []);
  });

  it('filters by result and slot together', () => {
    assert.deepEqual(shown('result=cancelled'), [3]);
    assert.deepEqual(shown('slot=1'), [2, 1]);
    assert.deepEqual(shown('slot=1&result=cancelled'), []);
  });

  it('sorts by each column, both ways', () => {
    assert.deepEqual(shown('sort=started'), [1, 2, 3]);
    assert.deepEqual(shown('sort=-for'), [2, 1, 3]);
    assert.deepEqual(shown('sort=for'), [3, 1, 2]);
    assert.deepEqual(shown('sort=job'), [1, 2, 3]);
    assert.deepEqual(shown('sort=-job'), [3, 2, 1]);
    assert.deepEqual(shown('sort=-slot'), [3, 2, 1]);
    assert.deepEqual(shown('sort=slot'), [2, 1, 3]);
    assert.deepEqual(shown('sort=result'), [3, 2, 1]);
  });

  it('leaves out what an address holds that nothing offers', () => {
    assert.deepEqual(
      readFilters(new URLSearchParams('result=won&slot=x&sort=size')),
      { q: '', result: '', slot: '', sort: '' }
    );
  });

  it('gives each header its first direction, then the other', () => {
    assert.equal(nextSort('', 'started'), 'started');
    assert.equal(nextSort('started', 'started'), '');
    assert.equal(nextSort('', 'for'), '-for');
    assert.equal(nextSort('-for', 'for'), 'for');
    assert.equal(nextSort('for', 'for'), '-for');
    assert.equal(nextSort('for', 'job'), 'job');
    assert.equal(nextSort('job', 'job'), '-job');
  });

  it('lists every sort a header gives for the select', () => {
    const offered = new Set(SORT_OPTIONS.map(option => option.value));
    for (const column of ['started', 'slot', 'job', 'for', 'result']) {
      const first = nextSort('slot' === column ? 'job' : 'slot', column);
      assert.ok(offered.has(first), first);
      assert.ok(offered.has(nextSort(first, column)), column);
    }
  });
});
