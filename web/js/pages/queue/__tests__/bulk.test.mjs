import assert from 'node:assert/strict';
import { it } from 'node:test';

import { stubWindow } from '../../../__tests__/window.mjs';

stubWindow('#/queue');
const { deletionScope } = await import('../history.mjs');
const { activeCommands, removal } = await import('../bulk.mjs');
const { authState } = await import('../../../lib/session.mjs');
const { confirmationText } =
  await import('../../../components/bulk-action-bar.mjs');

it('keeps explicit ids separate from matching history filters', () => {
  const filters = { project: 'p', state: 'failed', q: 'retry' };
  assert.deepEqual(deletionScope(['one'], filters, false), { ids: ['one'] });
  assert.deepEqual(deletionScope(['one'], filters, true), {
    all: true,
    ...filters,
  });
  assert.deepEqual(
    deletionScope(['one'], { project: '', state: '', q: '' }, true),
    { all: true }
  );
});
/**
 * @param {string} relation - Relation filter
 * @returns {string | undefined} The reason deletion is unavailable, if any
 */
const reason = relation =>
  removal({
    query: { view: 'history', project: '', state: '', q: '', relation },
    project: '',
    ids: ['one'],
    /** Nothing is selected here. */
    clear() {},
    /** Nothing is loaded here. */
    reload: async () => {},
  })?.allReason;
it('refuses to delete all matching jobs of a relation, which the server cannot filter by', t => {
  authState.value = /** @type {any} */ ({ user: { rights: { admin: true } } });
  t.after(() => (authState.value = null));
  assert.match(reason('reviewOf') ?? '', /Clear the Relation filter/);
  assert.equal(reason(''), undefined);
});
it('requires the exact count only above 100 matching rows', () => {
  assert.equal(confirmationText(false, 1714), '');
  assert.equal(confirmationText(true, 100), '');
  assert.equal(confirmationText(true, 101), '101');
});
/**
 * @param {string[]} states - Active job states
 * @returns {string[]} The paths of bulk commands enabled for the given job
 * states
 */
const enabled = (...states) =>
  activeCommands(states.map(state => ({ state })))
    .filter(c => c.valid)
    .map(c => c.path);
it('enables commands valid for every selected state', () => {
  assert.deepEqual(enabled('queued'), ['park', 'priority', 'cancel']);
  assert.deepEqual(enabled('queued', 'parked'), ['priority', 'cancel']);
  assert.deepEqual(enabled('queued', 'running'), ['cancel']);
  assert.deepEqual(enabled('queued', 'failed'), []);
});

const { collectRows, batchOptions, runBatch } =
  await import('../../../lib/bulk.mjs');

/**
 * @param {string} id - Example row
 * @returns {string} The supplied job ID
 */
const identity = id => id;
it('collects filtered pages once, including overlaps with already visible rows', async () => {
  const signal = new AbortController().signal;
  const rows = await collectRows(
    {
      items: ['second'],
      key: 'waiting',
      next: '0',
      /**
       * @param {string} cursor - Matching offset
       * @returns {Promise<{items: string[]; next: string | null}>} A page of
       * job IDs and the next test cursor
       */
      read: async cursor =>
        cursor === '0'
          ? { items: ['first', 'second'], next: '2' }
          : { items: ['third'], next: null },
    },
    identity,
    signal
  );
  assert.deepEqual(rows, ['second', 'first', 'third']);
});
it('refuses a looping cursor and stops on a filter change', async () => {
  const pages = {
    items: ['first'],
    key: 'waiting',
    next: 'same',
    /** Simulate a stalled cursor.
     * @returns {Promise<{items: string[]; next: string}>} An empty page with a
     * repeated cursor
     */
    read: async () => ({ items: [], next: 'same' }),
  };
  const controller = new AbortController();
  await assert.rejects(
    collectRows(pages, identity, controller.signal),
    /list changed/
  );
  controller.abort();
  await assert.rejects(collectRows(pages, identity, controller.signal), {
    name: 'AbortError',
  });
});
it('correlates audited edits without sending other row ids', () => {
  const first = batchOptions(3).headers['x-vespiary-batch'];
  assert.match(first, /^[0-9a-f-]{36}\/3$/);
  assert.notEqual(batchOptions(3).headers['x-vespiary-batch'], first);
});

it('reports partial success and stops at the failed row', async () => {
  const calls = /** @type {string[]} */ ([]);
  await assert.rejects(
    runBatch(['first', 'second', 'third'], async id => {
      calls.push(id);
      if (id === 'second') {
        throw new Error('Rejected');
      }
    }),
    /Item 2 of 3 failed. 1 completed. Rejected/
  );
  assert.deepEqual(calls, ['first', 'second']);
});
