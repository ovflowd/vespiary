import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { openStore } from '../index.mjs';

/** @import { Store } from '../types.d.ts' */

/**
 * Reads the `synchronous` level a store's connection runs with.
 *
 * @param {Store} store - The store
 * @returns {Promise<unknown>} SQLite's number for it: 1 NORMAL, 2 FULL
 */
const level = async store => {
  const row = await store.get('PRAGMA synchronous');

  return row?.synchronous;
};

describe("a SQLite store's synchronous level", () => {
  it('fsyncs every commit by default', async t => {
    // What the store asks for, not what SQLite answers: a test preload may
    // replace FULL, to spare the disk.
    const exec = t.mock.method(DatabaseSync.prototype, 'exec');
    const store = openStore({ driver: 'sqlite', path: ':memory:' });
    await store.close();

    const scripts = exec.mock.calls.map(call => call.arguments[0]);
    assert.ok(scripts.includes('PRAGMA synchronous = FULL'));
  });

  it('takes NORMAL when the config asks for it', async () => {
    const store = openStore({
      driver: 'sqlite',
      path: ':memory:',
      synchronous: 'NORMAL',
    });

    try {
      const value = await level(store);
      assert.equal(value, 1);
    } finally {
      await store.close();
    }
  });

  it('refuses a level it does not know, before it reaches the PRAGMA', () => {
    assert.throws(
      () =>
        openStore({
          driver: 'sqlite',
          path: ':memory:',
          synchronous: /** @type {any} */ ('OFF; DROP TABLE x'),
        }),
      /sqlite synchronous must be one of FULL, NORMAL/
    );
  });
});
