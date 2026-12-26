import assert from 'node:assert/strict';
import { it } from 'node:test';

import { ApiError } from '../api.mjs';
import {
  PAGE_BUDGET,
  readMore,
  recoverPage,
  RecoveryError,
} from '../paging.mjs';

const signal = new AbortController().signal;
const invalid = new ApiError(
  400,
  'E_INVALID_CONTINUATION',
  'Invalid or expired continuation'
);

it('replays expired history through overlapping pages and resumes at the fresh cursor', async () => {
  const rows = [{ id: 4 }, { id: 3 }, { id: 2 }];
  const calls = /** @type {string[]} */ ([]);
  /** @param {string} before - Page token
   * @returns {Promise<number>} Number appended
   */
  const append = async before => {
    const page = await readMore(
      before,
      signal,
      async cursor => {
        calls.push(cursor);
        if (cursor === 'expired') {
          throw invalid;
        }
        return cursor
          ? { items: [{ id: 2 }, { id: 1 }, { id: 1 }], next: 'fresh' }
          : { items: rows.slice(0, 2), next: 'second' };
      },
      new Set(rows.map(row => row.id))
    );
    assert.equal(page.next, 'fresh');
    rows.push(...page.items);
    return page.items.length;
  };
  const count = await recoverPage('expired', signal, append);
  assert.equal(count, 1);
  assert.deepEqual(
    rows.map(row => row.id),
    [4, 3, 2, 1]
  );
  assert.deepEqual(calls, ['expired', '', 'second']);
});

it('starts over again if the daemon invalidates a fresh cursor during replay', async () => {
  const calls = /** @type {string[]} */ ([]);
  const count = await recoverPage('old', signal, async cursor => {
    calls.push(cursor);
    if (calls.length < 3) {
      throw invalid;
    }
    return 1;
  });
  assert.equal(count, 1);
  assert.deepEqual(calls, ['old', '', '']);
});

it('stops after two failed replays and leaves unrelated errors alone', async () => {
  let attempts = 0;
  await assert.rejects(
    recoverPage('dead', signal, async () => {
      attempts++;
      throw invalid;
    }),
    RecoveryError
  );
  assert.equal(attempts, 3);
  const error = new ApiError(400, 'E_INVALID', 'Invalid filter');
  await assert.rejects(
    recoverPage('ok', signal, async () => {
      attempts++;
      throw error;
    }),
    error
  );
  assert.equal(attempts, 4);
});

it('pauses a 1,001-page sparse replay including the expired request in its budget', async () => {
  let calls = 0;
  let next = '';
  const count = await recoverPage(
    'expired',
    signal,
    async (cursor, lifetime, budget) => {
      const page = await readMore(
        cursor,
        lifetime,
        async before => {
          calls++;
          if (before === 'expired') {
            throw invalid;
          }
          return { items: [], next: calls <= 1002 ? String(calls) : null };
        },
        { seen: new Set(), budget }
      );
      next = page.next ?? '';
      return page.items.length;
    }
  );
  assert.equal(count, 0);
  assert.equal(calls, PAGE_BUDGET);
  assert.equal(next, String(PAGE_BUDGET));
});
