/** @import { Store } from '#store/types.d.ts' */

/**
 * Holds the thread, as a synchronous statement does.
 *
 * @param {number} ms - How long
 */
export const hold = ms => {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // Nothing else may run.
  }
};

/**
 * Makes every read of a store as slow as on a long history.
 *
 * @param {Store} store - The store
 * @param {number} ms - How long each read holds the thread
 */
export const slowReads = (store, ms) => {
  const { all, get } = store;
  store.all = async (sql, params) => {
    const rows = await all(sql, params);
    hold(ms);
    return rows;
  };
  store.get = async (sql, params) => {
    const row = await get(sql, params);
    hold(ms);
    return row;
  };
};

/**
 * Counts how often the event loop came round while a task ran: once or more
 * for each answer of the store, none for work that never pauses.
 *
 * @param {() => Promise<unknown>} task - The work
 * @returns {Promise<number>} The turns
 */
export const countTurns = async task => {
  let turns = 0;
  let running = true;

  /** Counts this turn and waits for the next. */
  const turn = () => {
    if (running) {
      turns += 1;
      setImmediate(turn);
    }
  };

  setImmediate(turn);

  try {
    await task();
  } finally {
    running = false;
  }

  return turns;
};
