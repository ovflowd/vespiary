import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MAX_JOB_SEARCH } from '#services/constants.mjs';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/queue' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { location } = await import('../../../lib/router.mjs');
const { filterChange, jobsParams, MAX_SEARCH, readQuery } =
  await import('../query.mjs');

/**
 * The queue's filters as read from a query string.
 *
 * @param {string} search - The query string of `#/queue`
 * @returns {ReturnType<typeof readQuery>} The filters
 */
const queryOf = search => {
  location.value = { path: '/queue', query: new URLSearchParams(search) };

  return readQuery();
};

describe('queue filters in the URL', () => {
  it('reads the search, trimmed and as long as the server takes', () => {
    assert.equal(MAX_SEARCH, MAX_JOB_SEARCH);
    assert.equal(queryOf('q=%20deploy%20').q, 'deploy');
    assert.equal(queryOf('').q, '');
    assert.equal(
      queryOf(`q=${'x'.repeat(MAX_SEARCH + 100)}`).q.length,
      MAX_SEARCH
    );
  });

  it('keeps a state only in the view it belongs to', () => {
    assert.equal(queryOf('view=history&state=running').state, '');
    assert.equal(queryOf('state=running').state, 'running');
  });

  it('sends the search to both views, with the other filters', () => {
    const active = queryOf('project=web&state=parked&q=fix login');
    assert.equal(
      String(jobsParams(active)),
      'project=web&q=fix+login&limit=50&state=parked'
    );

    assert.equal(
      String(jobsParams(active, 'j_1')),
      'project=web&q=fix+login&limit=50&after=j_1&state=parked'
    );
    const history = queryOf('view=history&q=fix');
    assert.equal(
      String(jobsParams(history, 'j_9')),
      'q=fix&limit=50&before=j_9&state=succeeded&state=failed&state=cancelled'
    );
  });

  it('sends no search when there is none', () => {
    assert.equal(String(jobsParams(queryOf(''))), 'limit=50');
  });

  it('goes back to the first page of the history when a filter changes', () => {
    assert.deepEqual(filterChange('q', 'deploy'), {
      q: 'deploy',
      before: null,
      after: null,
      page: null,
    });
    assert.deepEqual(filterChange('project', ''), {
      project: '',
      before: null,
      after: null,
      page: null,
    });
  });
});

const { readPage, pageQuery } =
  await import('../../../components/pagination.mjs');
const { toggled } = await import('../selection.mjs');

describe('record pages', () => {
  it('preserves filters and the previous URL across page and size changes', () => {
    const first = new URLSearchParams('q=fix&view=history');
    const next = pageQuery(first, 3, 25);
    assert.equal(String(next), 'q=fix&view=history&page=3&size=25');
    assert.deepEqual(readPage(next), { page: 3, size: 25, offset: 50 });
    assert.deepEqual(readPage(first), { page: 1, size: 50, offset: 0 });
    assert.deepEqual(
      readPage(new URLSearchParams('page=-2&size=500')),
      readPage(first)
    );
  });
  it('keeps other pages selected when toggling a whole page', () => {
    const first = toggled(new Set(), ['a', 'b'], true);
    const both = toggled(first, ['c', 'd'], true);
    assert.deepEqual([...both], ['a', 'b', 'c', 'd']);
    assert.deepEqual(toggled(both, ['c', 'd'], false), first);
  });
});
