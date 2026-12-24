/**
 * Runs `fn` once calls have paused for `quietMs`, but at the latest `maxMs`
 * after the first one, so calls that never pause cannot postpone it for good.
 *
 * @param {() => void} fn - What to run
 * @param {{ quietMs: number, maxMs: number }} waits - The pause to wait for,
 * and the longest wait
 * @returns {{ call: () => void, cancel: () => void }} Asks for a run, and drops
 * one that is still waiting
 */
export const debounced = (fn, { quietMs, maxMs }) => {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let quiet;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let deadline;

  /** Drops the waiting run. */
  const cancel = () => {
    clearTimeout(quiet);
    clearTimeout(deadline);
    deadline = undefined;
  };
  /** Runs `fn`; the next call starts a new wait. */
  const run = () => {
    cancel();
    fn();
  };
  /** Asks for a run. */
  const call = () => {
    clearTimeout(quiet);
    quiet = setTimeout(run, quietMs);
    deadline ??= setTimeout(run, maxMs);
  };

  return { call, cancel };
};
