import { setTimeout as sleep } from 'node:timers/promises';

import { WAIT_INTERVAL_MS, WAIT_TIMEOUT_MS } from './constants.mjs';

/** @import { WaitOptions } from '#test/types.d.ts' */

/**
 * Polls `condition` until it holds. This is the one polling helper for tests
 * that wait on another process or on a real timer they cannot mock; everything
 * in-process should await an event instead.
 *
 * @param {() => unknown} condition - Check to repeat; may return a promise
 * @param {WaitOptions} [options] - What is awaited (for the error), the timeout
 * and the poll interval
 * @returns {Promise<void>}
 */
export const waitUntil = async (
  condition,
  {
    what = 'a condition',
    timeoutMs = WAIT_TIMEOUT_MS,
    intervalMs = WAIT_INTERVAL_MS,
  } = {}
) => {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const done = await condition();

    if (done) {
      return;
    }

    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }

    await sleep(intervalMs);
  }
};
