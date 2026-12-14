/**
 * Runs `fn` every `ms` milliseconds. A tick that comes while the previous run is still going is skipped, so a slow
 * run never piles up behind itself. The timer is unref'd: it does not keep the process alive.
 * @param {number} ms
 * @param {() => Promise<unknown>} fn
 * @param {(error: unknown) => void} onError
 * @returns {NodeJS.Timeout}
 */
export function every(ms, fn, onError) {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    fn()
      .catch(onError)
      .finally(() => {
        busy = false;
      });
  }, ms);
  timer.unref();
  return timer;
}

/**
 * Runs work one at a time per key. A failed run does not block the next one; its error goes to its own caller.
 */
export function createKeyedLocks() {
  /** @type {Map<string, Promise<unknown>>} */
  const chains = new Map();
  return {
    /**
     * @template T
     * @param {string} key
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    run(key, fn) {
      const previous = chains.get(key) ?? Promise.resolve();
      const next = previous.then(fn, fn);
      const settled = next.catch(() => {});
      chains.set(key, settled);
      void settled.finally(() => {
        if (chains.get(key) === settled) chains.delete(key);
      });
      return next;
    },
  };
}
