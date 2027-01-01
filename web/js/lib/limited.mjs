/**
 * Runs at most some tasks at a time, the rest in the order they came.
 *
 * @param {number} most - How many at a time
 * @returns {<T>(task: () => Promise<T>) => Promise<T>} Runs a task in its turn
 */
export const limited = most => {
  let free = most;
  /** @type {(() => void)[]} */
  const waiting = [];

  return async task => {
    if (free) {
      free -= 1;
    } else {
      await new Promise(resolve => waiting.push(() => resolve(undefined)));
    }

    try {
      const result = await task();

      return result;
    } finally {
      const next = waiting.shift();

      if (next) {
        next();
      } else {
        free += 1;
      }
    }
  };
};
