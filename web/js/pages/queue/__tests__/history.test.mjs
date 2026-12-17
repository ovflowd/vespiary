import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/queue?view=history' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { HistoryPager, pageRange } = await import('../history.mjs');
const { Pager } = await import('../../../components/list-controls.mjs');

/**
 * The page controls of the history as they render.
 *
 * @param {any} page - The page shown
 * @returns {any} The rendered pager, or null
 */
const pagerOf = page =>
  Pager(/** @type {any} */ (HistoryPager({ page })).props);

/**
 * Jobs with ids, newest first.
 *
 * @param {string[]} ids - The ids
 * @returns {any[]} The jobs
 */
const jobsOf = ids => ids.map(id => ({ id }));

/**
 * The disabled flags of the Newer and Older buttons of a page of two jobs out
 * of six.
 *
 * @param {number} offset - Jobs newer than the page
 * @returns {boolean[]} Newer, then Older
 */
const disabled = offset => {
  const pager = pagerOf({ jobs: jobsOf(['y', 'x']), total: 6, offset });
  return [pager?.props.children]
    .flat()
    .filter(child => child?.type === 'button')
    .map(button => button.props.disabled);
};

describe('queue history pages', () => {
  it('names the range of a page and the total', () => {
    assert.equal(
      pageRange({ jobs: jobsOf(['c', 'b']), total: 7, offset: 2 }),
      '3–4 of 7'
    );
    assert.equal(pageRange({ jobs: [], total: 7, offset: 7 }), '0 of 7');
  });

  it('shows no page controls when everything fits on one page', () => {
    const pager = pagerOf({ jobs: jobsOf(['b', 'a']), total: 2, offset: 0 });
    assert.equal(pager, null);
  });

  it('offers newer and older pages only where there are some', () => {
    assert.deepEqual(disabled(0), [true, false]);
    assert.deepEqual(disabled(2), [false, false]);
    assert.deepEqual(disabled(4), [false, true]);
  });
});
