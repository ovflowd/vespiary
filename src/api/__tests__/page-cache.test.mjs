import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  PAGE_CACHE_ENTRIES,
  PAGE_CACHE_FRESH_MS,
  PAGE_CACHE_MAX_BYTES,
  PAGE_CACHE_SLOW_MS,
  PAGE_CACHE_STALE_MS,
} from '../constants.mjs';
import { createPageCache } from '../page-cache.mjs';

/**
 * @typedef {{ scope?: string[] | null, params?: Record<string, string>,
 * takes?: number, value?: string, wait?: Promise<void>, fail?: boolean }} Page
 * @typedef {{ value: string, asOf: number }} Answer
 * @typedef {{ clock: { at: number }, errors: unknown[],
 * read: (page?: Page) => Promise<Answer>,
 * says: (expected: string, page?: Page) => Promise<void>,
 * computed: () => number }} Harness
 */

/**
 * A cache on a clock the test sets, and pages that take as long as asked.
 *
 * @returns {Harness} The clock, the errors, `read` and `says`
 */
const setup = () => {
  const clock = {
    at: 1_000_000,
    /** @returns {number} The time */
    now: () => clock.at,
  };
  /** @type {unknown[]} */
  const errors = [];
  const cache = createPageCache({
    clock,
    onError: error => errors.push(error),
  });
  let computed = 0;

  /**
   * Reads a page.
   *
   * @param {Page} [page] - What it is of, how long computing it takes and
   * what it then says
   * @returns {Promise<Answer>} The answer
   */
  const read = async ({
    scope = null,
    params = {},
    takes = PAGE_CACHE_SLOW_MS,
    value = 'one',
    wait,
    fail,
  } = {}) => {
    const json = await cache.cached('page', scope, params, async () => {
      computed += 1;
      await wait;
      clock.at += takes;

      if (fail) {
        throw new Error('no database');
      }

      return { value };
    });

    return JSON.parse(json);
  };

  /**
   * Checks what a page says now.
   *
   * @param {string} expected - Its value
   * @param {Page} [page] - The page
   * @returns {Promise<void>}
   */
  const says = async (expected, page) => {
    const answer = await read(page);

    assert.equal(answer.value, expected);
  };

  return { clock, errors, read, says, computed: () => computed };
};

describe('page cache', () => {
  it('keeps a page only when computing it was slow', async () => {
    const { read, says } = setup();

    await read({ takes: PAGE_CACHE_SLOW_MS - 1 });
    await says('two', { value: 'two' });
    await says('two', { value: 'three' });
  });

  it('keeps no projects apart from every project', async () => {
    const { read, says } = setup();

    await read({ scope: null, value: 'all' });
    await says('none', { scope: [], value: 'none' });
    await read({ scope: ['*'], value: 'star' });
    await says('all', { scope: null });
    await says('none', { scope: [] });
  });

  it('keeps projects and queries apart, in any order of the projects', async () => {
    const { read, says } = setup();

    await read({ scope: ['a', 'b'], value: 'ab' });
    await says('ab', { scope: ['b', 'a'] });
    await says('a', { scope: ['a'], value: 'a' });
    await says('x', { scope: ['a,b'], value: 'x' });
    const other = { scope: ['a', 'b'], params: { since: '7d' }, value: '7d' };
    await says('7d', other);
  });

  it('answers an older page at once and computes it again once', async () => {
    const { clock, read, computed, says } = setup();
    const first = await read();
    clock.at = first.asOf + PAGE_CACHE_FRESH_MS;
    const { promise: wait, resolve } = Promise.withResolvers();

    for (let i = 0; i < 3; i += 1) {
      const answer = await read({ value: 'two', wait });
      assert.deepEqual(answer, first);
    }
    assert.equal(computed(), 2);
    resolve(undefined);
    await setImmediate();

    await says('two');
    assert.equal(computed(), 2);
  });

  it('makes the caller wait for a page too old, or from a clock set back', async () => {
    const { clock, read, says } = setup();
    const first = await read();

    clock.at = first.asOf + PAGE_CACHE_STALE_MS;
    const second = await read({ value: 'two' });
    assert.equal(second.value, 'two');

    clock.at = second.asOf - 1;
    await says('three', { value: 'three' });
  });

  it('keeps a newer page when an older computation ends after it', async () => {
    const { clock, read, says } = setup();
    const first = await read();
    clock.at = first.asOf + PAGE_CACHE_FRESH_MS;
    const { promise: wait, resolve } = Promise.withResolvers();
    await read({ value: 'behind', wait });

    clock.at = first.asOf + PAGE_CACHE_STALE_MS;
    await read({ value: 'newer' });
    resolve(undefined);
    await setImmediate();

    await says('newer');
  });

  it('drops a page that became fast to compute', async () => {
    const { clock, read, says } = setup();
    const first = await read();
    clock.at = first.asOf + PAGE_CACHE_FRESH_MS;

    await read({ takes: 0 });
    await setImmediate();

    await says('two', { value: 'two' });
  });

  it('reports a failed computation behind, and tries again', async () => {
    const { clock, errors, read, computed, says } = setup();
    const first = await read();
    clock.at = first.asOf + PAGE_CACHE_FRESH_MS;

    const older = await read({ fail: true });
    assert.deepEqual(older, first);
    await setImmediate();
    assert.equal(errors.length, 1);
    await read({ value: 'two' });
    await setImmediate();

    assert.equal(computed(), 3);
    await says('two');
    await assert.rejects(read({ scope: [], fail: true }), /no database/);
  });

  it('keeps no page over the size limit, and the newest of too many', async () => {
    const { read, says } = setup();
    const big = 'é'.repeat(PAGE_CACHE_MAX_BYTES / 2);

    await read({ value: big });
    await says('one');

    for (let i = 0; i <= PAGE_CACHE_ENTRIES; i += 1) {
      await read({ params: { i: String(i) }, value: 'kept' });
    }
    const second = { params: { i: '1' } };
    await says('kept', second);
    await says('one', { params: { i: '0' } });
  });

  it('is imported by routes only, so nothing decides by it', () => {
    const src = fileURLToPath(new URL('../../', import.meta.url));
    const importers = globSync('**/*.mjs', { cwd: src })
      .map(path => path.replaceAll('\\', '/'))
      .filter(path => !path.includes('__tests__/'))
      .filter(path =>
        /(from|import\()\s*'[^']*page-cache\.mjs'/.test(
          readFileSync(join(src, path), 'utf8')
        )
      );

    const outside = importers.filter(path => !path.startsWith('api/routes/'));
    assert.ok(importers.length > 0);
    assert.deepEqual(outside, []);
  });
});
