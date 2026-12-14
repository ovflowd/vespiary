/**
 * An abort signal that fires on Ctrl-C (SIGINT) for as long as the handle
 * lives, so a streaming command can stop cleanly instead of being killed.
 * Dispose it (`using interrupt = onInterrupt()`) to remove the listener.
 *
 * @returns {{ signal: AbortSignal, abort: () => void } & Disposable} The
 * signal, a way to abort it early, and its disposer
 */
export const onInterrupt = () => {
  const controller = new AbortController();

  /**
   * Aborts the signal, as Ctrl-C would.
   *
   * @returns {void}
   */
  const abort = () => controller.abort();

  process.once('SIGINT', abort);

  return {
    signal: controller.signal,
    abort,
    /**
     * Stops listening for Ctrl-C.
     *
     * @returns {void}
     */
    [Symbol.dispose]() {
      process.off('SIGINT', abort);
    },
  };
};
