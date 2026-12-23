import { setTimeout as delay } from 'node:timers/promises';

/**
 * The run under way, or the last one, of each timer `every` made.
 *
 * @type {WeakMap<NodeJS.Timeout, Promise<void>>}
 */
const runs = new WeakMap();

/**
 * Runs `task` every `ms` milliseconds. A tick that comes while the previous
 * run is still going is skipped, so a slow run never piles up behind itself.
 * The timer is unref'd: it does not keep the process alive.
 *
 * @param {number} ms - The interval between ticks
 * @param {() => Promise<unknown>} task - The work to run on each tick
 * @param {(error: unknown) => void} onError - Receives what a run throws
 * @returns {NodeJS.Timeout} The interval timer, for `clearInterval`
 */
export const every = (ms, task, onError) => {
  let busy = false;

  /**
   * Runs the task once.
   *
   * @returns {Promise<void>}
   */
  const run = async () => {
    busy = true;

    try {
      await task();
    } catch (error) {
      onError(error);
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(() => {
    if (!busy) {
      runs.set(timer, run());
    }
  }, ms);

  timer.unref();

  return timer;
};

/**
 * Stops timers `every` made and waits for the runs under way, so none of them
 * goes on after what it works with, such as the store, is closed.
 *
 * @param {(NodeJS.Timeout | undefined)[]} timers - The timers
 * @returns {Promise<void>}
 */
export const stopTimers = async timers => {
  for (const timer of timers) {
    clearInterval(timer);
  }

  await Promise.all(timers.map(timer => timer && runs.get(timer)));
};

/**
 * Waits for a promise to settle, whichever way.
 *
 * @param {Promise<unknown> | undefined} promise - The promise to wait for
 * @returns {Promise<void>}
 */
const settled = async promise => {
  try {
    await promise;
  } catch {
    // Its own caller handles the failure.
  }
};

/**
 * Runs a task once an earlier one settled.
 *
 * @template T
 * @param {Promise<void> | undefined} previous - The run to wait for, if any
 * @param {() => Promise<T>} task - The work to run next
 * @returns {Promise<T>} What `task` returns or throws
 */
const runAfter = async (previous, task) => {
  await previous;

  return task();
};

/**
 * Runs work one at a time per key. A failed run does not block the next one;
 * its error goes to its own caller.
 *
 * @returns {{ run: <T>(key: string, task: () => Promise<T>) => Promise<T> }}
 * The lock set
 */
export const createKeyedLocks = () => {
  /** @type {Map<string, Promise<void>>} */
  const chains = new Map();

  /**
   * Drops a key's chain once its last run is done, unless a newer run joined.
   *
   * @param {string} key - The lock key
   * @param {Promise<void>} tail - The chain's tail when the run was queued
   * @returns {Promise<void>}
   */
  const release = async (key, tail) => {
    await tail;

    if (chains.get(key) === tail) {
      chains.delete(key);
    }
  };

  return {
    /**
     * Runs `task` after every earlier run under the same key settled.
     *
     * @template T
     * @param {string} key - The lock key
     * @param {() => Promise<T>} task - The work to serialize
     * @returns {Promise<T>} What `task` returns or throws
     */
    run(key, task) {
      const next = runAfter(chains.get(key), task);
      const tail = settled(next);

      chains.set(key, tail);
      void release(key, tail);

      return next;
    },
  };
};

/**
 * Resolves with `undefined` after `ms`, or as soon as `signal` aborts.
 *
 * @param {number} ms - Delay in milliseconds
 * @param {AbortSignal} signal - Cancels the wait
 * @returns {Promise<undefined>} Resolves either way
 */
const expire = async (ms, signal) => {
  try {
    await delay(ms, undefined, { ref: false, signal });
  } catch {
    // Aborted: the awaited work settled first, so nobody reads this result.
  }

  return undefined;
};

/**
 * Waits for `promise`, but no longer than `ms`: past that it gives up waiting
 * (the work itself goes on) and resolves with `undefined`.
 *
 * @template T
 * @param {Promise<T>} promise - Work to wait for; its rejection is passed on
 * @param {number} ms - Longest wait in milliseconds
 * @returns {Promise<T | undefined>} The promise's value, or undefined on
 * timeout
 */
export const withTimeout = async (promise, ms) => {
  const controller = new AbortController();

  try {
    return await Promise.race([promise, expire(ms, controller.signal)]);
  } finally {
    controller.abort();
  }
};
