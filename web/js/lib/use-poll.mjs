import { useEffect, useRef, useState } from 'preact/hooks';

import { TICK_MS } from './constants.mjs';

/**
 * A value that follows another once it has kept still for `ms`, so a search
 * asks the server once the typing pauses rather than on every key.
 *
 * @template T
 * @param {T} value - The value as typed
 * @param {number} ms - How long it must keep still
 * @returns {T} The value as of its last pause
 */
export const useDebounced = (value, ms) => {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);

    return () => clearTimeout(timer);
  }, [value, ms]);

  return settled;
};

/** @type {Map<number,{listeners:Set<()=>void>,timer:ReturnType<typeof setInterval>}>} */
const clocks = new Map();

/**
 * Re-renders every `ms` so relative times ("3 min ago") stay right.
 *
 * @param {number} [ms] - Re-render period
 * @returns {void}
 */
export const useTick = (ms = TICK_MS) => {
  const [, setTick] = useState(0);
  useEffect(() => {
    let clock = clocks.get(ms);
    if (!clock) {
      const listeners = new Set();
      const timer = setInterval(() => {
        for (const notify of listeners) {
          notify();
        }
      }, ms);
      clock = { listeners, timer };
      clocks.set(ms, clock);
    }
    const { listeners, timer } = clock;
    /**
     * Refresh this subscriber on the shared interval.
     * @returns {void} No return value.
     */
    const update = () => setTick(value => value + 1);
    listeners.add(update);
    return () => {
      listeners.delete(update);
      if (!listeners.size) {
        clearInterval(timer);
        clocks.delete(ms);
      }
    };
  }, [ms]);
};

/**
 * Runs `step` every `intervalMs`, starting the wait only once the last run has
 * ended, so a slow reply never stacks requests. Stops when `step` returns
 * false or throws, or when `signal` aborts; `step` gets the signal, to pass on
 * to its requests.
 *
 * @param {(signal: AbortSignal) => Promise<boolean | void>} step - One poll
 * @param {number} intervalMs - Wait between the end of a run and the next
 * @param {AbortSignal} signal - Ends the polling
 * @returns {void}
 */
export const pollLoop = (step, intervalMs, signal) => {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /**
   * Runs the step, then times the next run unless it is over.
   *
   * @returns {Promise<void>}
   */
  const tick = async () => {
    let again = false;
    try {
      const result = await step(signal);
      again = result !== false;
    } catch {
      // The step reports its own errors; a throw ends the polling.
    }

    if (again && !signal.aborted) {
      timer = setTimeout(() => void tick(), intervalMs);
    }
  };

  timer = setTimeout(() => void tick(), intervalMs);
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
};

/**
 * Polls with `pollLoop` while `intervalMs` is set, starting over when `deps`
 * change and stopping on unmount; either aborts the run in flight, so a late
 * reply is never applied.
 *
 * @param {(signal: AbortSignal) => Promise<boolean | void>} step - One poll,
 * with the latest render's values; it should ignore a failure once `signal`
 * is aborted
 * @param {number | null} intervalMs - Wait between runs, or null not to poll
 * @param {unknown[]} deps - Values whose change starts the polling over
 * @returns {void}
 */
export const usePoll = (step, intervalMs, deps) => {
  const stepRef = useRef(step);
  stepRef.current = step;

  useEffect(() => {
    if (!intervalMs) {
      return undefined;
    }

    const controller = new AbortController();
    pollLoop(next => stepRef.current(next), intervalMs, controller.signal);

    return () => controller.abort();
  }, [intervalMs, ...deps]);
};
