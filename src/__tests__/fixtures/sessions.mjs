import { openStore } from '#store/index.mjs';

/** @import { TestDaemon } from './types.d.ts' */

/**
 * Runs SQL on a daemon's database, as another process would.
 *
 * @template T
 * @param {TestDaemon} d - The daemon
 * @param {(store: ReturnType<typeof openStore>) => Promise<T>} run - The work
 * @returns {Promise<T>} Its result
 */
export const withStore = async (d, run) => {
  const store = openStore({ driver: 'sqlite', path: d.daemon.ctx.paths.db });

  try {
    const result = await run(store);

    return result;
  } finally {
    await store.close();
  }
};

/**
 * Makes the last passkey confirmation of every session this old.
 *
 * @param {TestDaemon} d - The daemon
 * @param {number} ms - Its age
 * @returns {Promise<void>}
 */
export const ageSessions = (d, ms) =>
  withStore(d, async store => {
    const at = Date.now() - ms;
    // As if it had been given then: its window moves with it.
    await store.run(
      `UPDATE web_sessions SET confirmed_until = ? + confirmed_until - created_at,
         created_at = ?`,
      [at, at]
    );
  });
