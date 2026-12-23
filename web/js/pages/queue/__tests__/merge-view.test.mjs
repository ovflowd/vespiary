import assert from 'node:assert/strict';
import { it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/queue' },
  addEventListener() {},
});
const { lanePrefix, laneView, tabChange } = await import('../merge-view.mjs');

const lane = {
  project: 'web',
  base: 'main',
  entries: [
    { id: 'a', category: 'Retired' },
    { id: 'b', category: 'Waiting' },
    { id: 'c' },
  ],
};

/** @param {string} query - URL query
 * @param {string} [prefix] - Query key prefix */
const view = (query, prefix = '') =>
  laneView(new URLSearchParams(query), lane, prefix);

it('opens the tab in the URL, else the one with the linked entry', () => {
  assert.deepEqual(view(''), { tab: 'Active', target: null });
  assert.equal(view('state=retired').tab, 'History');
  assert.equal(view('state=history').tab, 'History');
  assert.equal(view('state=running').tab, 'Active');
  assert.deepEqual(view('entry=a&base=main'), { tab: 'History', target: 'a' });
  assert.deepEqual(view('entry=c&base=main'), { tab: 'Active', target: 'c' });
  assert.equal(view('entry=a&base=main&state=failed').tab, 'Failed');
  assert.deepEqual(view('entry=a&base=next'), { tab: 'Active', target: null });
  assert.deepEqual(view('entry=x&base=main'), { tab: 'Active', target: null });
});

it('keeps several queues apart in the URL', () => {
  assert.equal(lanePrefix(lane, 1), '');
  const prefix = lanePrefix(lane, 2);
  assert.equal(prefix, 'web-main-');
  assert.equal(view('state=retired', prefix).tab, 'Active');
  assert.equal(view('web-main-state=history', prefix).tab, 'History');
});

it('starts another tab on its first page and drops the linked entry', () => {
  assert.deepEqual(tabChange('History', '', null), {
    state: 'history',
    page: null,
  });
  assert.deepEqual(tabChange('Active', 'web-main-', 'a'), {
    'web-main-state': null,
    'web-main-page': null,
    entry: null,
    base: null,
  });
});
