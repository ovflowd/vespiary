import assert from 'node:assert/strict';
import { it } from 'node:test';

import { memoryCommand } from '#api/routes/memories.mjs';
import { createTestServices } from '#test/services.mjs';

import { api, ApiError } from '../api.mjs';
import { reconcile, requestFiles, ready } from '../memory-import.mjs';

/** @import {Row} from '../memory-import.mjs' */
/** @param {string} text - Source
 * @param {number} i - File number
 * @returns {{ path: string; note: { name: string; text: string } }} The i, i and text.
 */
const file = (text, i) => ({
  path: `${i}.md`,
  note: { name: `${i}.md`, text },
});

/** @param {Row[]} rows - Selection
 * @param {boolean} [commit] - Import previewed notes
 * @param {Row} [only] - Retry target
 * @returns {Promise<Row[]>} The import rows after the requested retry completes.
 */
const run = async (rows, commit = false, only) => {
  const result = await requestFiles(
    rows,
    { scope: 'shared', commit, only },
    new AbortController().signal,
    () => {}
  );
  return reconcile(result);
};

const admin = /** @type {const} */ ({
  actor: 'cli',
  role: 'admin',
  via: 'socket',
});

it('batches Markdown requests, isolates failures and pauses on 429', async t => {
  await using test = await createTestServices();
  const calls = /** @type {number[]} */ ([]);
  t.mock.method(
    api,
    'post',
    async (/** @type {string} */ _, /** @type {{files:unknown[]}} */ input) => {
      calls.push(input.files.length);
      if (calls.length === 3) {
        throw new ApiError(413, 'E_HTTP', 'Too large');
      }
      if (calls.length === 4) {
        throw new ApiError(429, 'E_RATE_LIMITED', 'Try later');
      }
      return memoryCommand(test.services, admin, input);
    }
  );
  for (const count of [500, 4]) {
    const files = Array.from({ length: count }, (_, i) =>
      file(`note ${count} ${i}`, i)
    );
    if (count === 4) {
      files[1] = file('~~~', 1);
    }
    let rows = await run(files);
    if (count === 4) {
      assert.deepEqual(calls, [500, 500, 4, 2]);
      assert.ok(rows.every(row => row.paused));
      rows = await run(rows, false, rows[0]);
      assert.match(rows[1].error ?? '', /Unclosed/);
    }
    const saved = await run(rows, true);
    const ids = saved.flatMap(row => row.ids ?? []);
    assert.equal(new Set(ids).size, count === 500 ? 500 : 3);
    assert.ok(saved.every(row => row.error || row.ids?.length === 1));
  }
  assert.deepEqual(calls, [500, 500, 4, 2, 4, 3]);
});

it('recounts duplicate sections across additions and removals', async t => {
  await using test = await createTestServices();
  t.mock.method(
    api,
    'post',
    (/** @type {string} */ _, /** @type {unknown} */ input) =>
      memoryCommand(test.services, admin, input)
  );
  for (const together of [true, false]) {
    const files = [
      'hello world',
      'Hello   WORLD',
      '# Same\nHello world\n# Other\nDifferent',
    ].map(file);
    let rows = await run(together ? files : files.slice(0, 1));
    if (!together) {
      rows = await run([...rows, ...files.slice(1)]);
    }
    assert.deepEqual(rows.map(ready), [true, false, true]);
    assert.deepEqual(
      rows.map(row => row.duplicates),
      [0, 1, 1]
    );
    const remaining = reconcile(rows.slice(1));
    assert.deepEqual(remaining.map(ready), [true, true]);
    assert.equal(remaining[0].duplicates, 0);
    assert.equal(reconcile(remaining.slice(1))[0].sections?.length, 2);
    if (!together) {
      await run(rows.slice(0, 1), true);
      const saved = await run(remaining, true);
      assert.deepEqual(
        saved.map(row => row.ids?.length),
        [0, 1]
      );
      assert.deepEqual(
        saved.map(row => row.duplicates),
        [1, 1]
      );
    }
  }
});
