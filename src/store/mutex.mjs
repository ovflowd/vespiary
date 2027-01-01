/**
 * A promise-chain mutex: each run starts once every earlier one settled.
 *
 * @returns {<T>(fn: () => Promise<T>) => Promise<T>} Runs `fn` exclusively
 */
export const createMutex = () => {
  /** @type {Promise<void>} */
  let tail = Promise.resolve();

  return async fn => {
    const previous = tail;
    /** @type {PromiseWithResolvers<void>} */
    const { promise, resolve } = Promise.withResolvers();

    tail = promise;

    try {
      await previous;

      const result = await fn();

      return result;
    } finally {
      resolve();
    }
  };
};
