import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

import { ApiError, fieldErrors } from './api.mjs';
import { LIVE_RELOAD_DEBOUNCE_MS, TICK_MS } from './constants.mjs';
import { subscribe } from './live.mjs';

/** @import { Resource, ResourceOptions, Submission } from '../types.d.ts' */

/**
 * Calls `reload` (debounced) whenever a live event matching one of `events`
 * arrives.
 *
 * @param {string[] | undefined} events - Live event patterns, or none
 * @param {number} debounceMs - Quiet time before reloading
 * @param {() => Promise<void>} reload - Stable reload function
 * @returns {void}
 */
const useLiveReload = (events, debounceMs, reload) => {
  const key = events?.join(',') ?? '';
  useEffect(() => {
    if (!key) {
      return undefined;
    }

    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const unsubscribe = subscribe(key.split(','), () => {
      clearTimeout(timer);
      timer = setTimeout(() => void reload(), debounceMs);
    });

    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [key]);
};

/**
 * Calls `reload` every `intervalMs` while the page is visible.
 *
 * @param {number | undefined} intervalMs - Polling period, or none
 * @param {() => Promise<void>} reload - Stable reload function
 * @returns {void}
 */
const usePolling = (intervalMs, reload) => {
  useEffect(() => {
    if (!intervalMs) {
      return undefined;
    }

    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void reload();
      }
    }, intervalMs);

    return () => clearInterval(timer);
  }, [intervalMs]);
};

/**
 * Loads data and keeps it fresh: reloads when `deps` change, when a matching
 * live event arrives (debounced), and optionally on an interval. A newer load
 * aborts the one still running.
 *
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} loader - Fetches the data; must
 * honour the signal
 * @param {unknown[]} deps - Values whose change starts over with a fresh load
 * @param {ResourceOptions} [options] - Live events and polling that trigger
 * reloads
 * @returns {Resource<T>} The data, the last error, whether the first load is
 * running, and `reload`
 */
export const useResource = (loader, deps, options = {}) => {
  const [data, setData] = useState(/** @type {T | undefined} */ (undefined));
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  const [loading, setLoading] = useState(true);
  const controller = useRef(/** @type {AbortController | null} */ (null));
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const reload = useCallback(async () => {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;

    try {
      const result = await loaderRef.current(current.signal);
      if (!current.signal.aborted) {
        setData(result);
        setError(null);
      }
    } catch (caught) {
      if (!current.signal.aborted) {
        setError(/** @type {Error} */ (caught));
      }
    } finally {
      if (!current.signal.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    setData(undefined);
    void reload();

    return () => controller.current?.abort();
  }, deps);

  useLiveReload(
    options.events,
    options.debounceMs ?? LIVE_RELOAD_DEBOUNCE_MS,
    reload
  );
  usePolling(options.intervalMs, reload);

  return { data, error, loading, reload };
};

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
    /** Refresh this subscriber on the shared interval. */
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

/**
 * The message of a failed submit.
 *
 * @param {unknown} error - What the action threw
 * @returns {string} Its message
 */
const messageOf = error => /** @type {Error} */ (error).message;

/**
 * Submit handling shared by the forms: busy state, inline field errors from
 * E_INVALID, a general error otherwise.
 *
 * @param {() => Promise<void>} action - Runs on submit, with the latest
 * render's values
 * @param {{ describe?: (error: unknown) => string }} [options] - Turns a thrown
 * error into the general error text
 * @returns {Submission} State to render and the `onSubmit` handler
 */
export const useSubmit = (action, options = {}) => {
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState(
    /** @type {Record<string, string>} */ ({})
  );
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const describe = options.describe ?? messageOf;

  /** @param {SubmitEvent} event - The form's submit event */
  const onSubmit = async event => {
    event.preventDefault();
    setBusy(true);
    setErrors({});
    setError(null);

    try {
      await action();
    } catch (caught) {
      setErrors(caught instanceof ApiError ? fieldErrors(caught.details) : {});
      setError(describe(caught));
    } finally {
      setBusy(false);
    }
  };

  return { busy, errors, error, onSubmit };
};

/**
 * Form state as one object, with a change-handler factory per field, and an
 * update of the whole draft for a change that moves several fields at once.
 *
 * @template {Record<string, unknown>} T
 * @param {T} initial - The starting values
 * @returns {[T, <K extends keyof T>(key: K) => (value: T[K]) => void, (change: (current: T) => T) => void]}
 * The values, a factory of field change handlers, and the update
 */
export const useDraft = initial => {
  const [draft, setDraft] = useState(initial);
  /**
   * A change handler for one field.
   *
   * @template {keyof T} K
   * @param {K} key - The field
   * @returns {(value: T[K]) => void} Stores its new value
   */
  const set = key => value =>
    setDraft(current => ({ ...current, [key]: value }));

  return [draft, set, setDraft];
};
