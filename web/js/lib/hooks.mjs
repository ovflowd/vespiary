import { signal as createSignal } from '@preact/signals';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'preact/hooks';

import { ApiError, fieldErrors } from './api.mjs';
import { LIVE_RELOAD_DEBOUNCE_MS, TICK_MS } from './constants.mjs';
import { useDraftValue } from './draft-scope.mjs';
import { subscribe } from './live.mjs';

/** @import { Resource, ResourceOptions, Submission } from '../types.d.ts' */

/**
 * Calls `reload` (debounced) whenever a live event matching one of `events`
 * arrives.
 *
 * @param {string[] | undefined} events - Live event patterns, or none
 * @param {number} debounceMs - Quiet time before reloading
 * @param {() => Promise<void>} reload - Refresh function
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
 * @param {() => Promise<void>} reload - Refresh function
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
 * Reloads on live events and polling, and keeps an event that arrived after a
 * load started for the next refresh.
 *
 * @param {ResourceOptions} options - Live events and polling
 * @param {{ controller: { current: AbortController | null }, refreshPending: { current: boolean } }} state - The running load and whether one is queued
 * @param {() => Promise<void>} reload - Loads the resource
 */
const useReloadTriggers = (options, { controller, refreshPending }, reload) => {
  /** Run now, or after the current load. */
  const refresh = async () => {
    if (controller.current) {
      refreshPending.current = true;
      return;
    }
    await reload();
  };
  useLiveReload(
    options.events,
    options.debounceMs ?? LIVE_RELOAD_DEBOUNCE_MS,
    refresh
  );
  usePolling(options.intervalMs, async () => {
    if (!controller.current) {
      await reload();
    }
  });
};

/**
 * Loads data and keeps it fresh: reloads when `deps` change, when a matching
 * live event arrives (debounced), and optionally on an interval. Background
 * refreshes let the current load finish. Explicit reloads can supersede it.
 *
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} loader - Fetches the data; must
 * honour the signal
 * @param {unknown[]} deps - Values whose change starts over with a fresh load
 * @param {ResourceOptions} [options] - Live events and polling that trigger
 * reloads
 * @returns {Resource<T> & {replace: (value: T) => void}} The resource, with a
 * way to adopt a successful write response
 */
export const useResource = (loader, deps, options = {}) => {
  const [data, setData] = useState(/** @type {T | undefined} */ (undefined));
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  const [loading, setLoading] = useState(true);
  const controller = useRef(/** @type {AbortController | null} */ (null));
  const refreshPending = useRef(false);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const reload = useCallback(async () => {
    controller.current?.abort();
    refreshPending.current = false;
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
        controller.current = null;
        setLoading(false);
        if (refreshPending.current) {
          void reload();
        }
      }
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    setData(undefined);
    void reload();

    return () => controller.current?.abort();
  }, deps);

  useReloadTriggers(options, { controller, refreshPending }, reload);

  /** @param {T} value - Data returned by a successful write */
  const replace = value => {
    controller.current?.abort();
    controller.current = null;
    setData(value);
    setError(null);
    setLoading(false);
  };

  return { data, error, loading, reload, replace };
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

/**
 * Whether a media query holds, as the window changes.
 *
 * @param {string} query - e.g. `(width < 760px)`
 * @returns {boolean} True while it does
 */
export const useMedia = query => {
  const [matches, setMatches] = useState(
    () => typeof matchMedia === 'function' && matchMedia(query).matches
  );

  useEffect(() => {
    const list = matchMedia(query);
    /** Follows the window. */
    const change = () => setMatches(list.matches);
    change();
    list.addEventListener('change', change);

    return () => list.removeEventListener('change', change);
  }, [query]);

  return matches;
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

/** @import { Signal } from '@preact/signals' */

/** @typedef {Omit<Submission, 'onSubmit' | 'run'>} SubmitStatus */
/** @typedef {{ status: Signal<SubmitStatus>, complete?: (result: any) => void | Promise<void>, setPending?: (pending: boolean) => void }} SubmitState */

/**
 * Creates the state for a form submission.
 * @returns {SubmitState} The submission state
 */
export const newSubmitState = () => ({
  status: createSignal({ busy: false, error: null, errors: {} }),
});

/**
 * Runs form actions under one pending guard, with inline field errors from
 * E_INVALID and a general error otherwise.
 *
 * @template T
 * @param {() => Promise<T>} action - Runs on submit, with the latest render's values
 * @param {{ savesDraft?: boolean, describe?: (error: unknown) => string, onSuccess?: (value: T) => void | Promise<void>, setPending?: (pending: boolean) => void, retained?: SubmitState, onSaved?: () => void }} [options]
 * - Error text, completion while mounted, the dialog's close lock and optional
 * state kept outside the form
 * @returns {Submission} State to render and handlers for submit and other actions
 */
export const useSubmit = (action, options = {}) => {
  const [local] = useState(newSubmitState);
  const { retained, onSaved, onSuccess, setPending } = options;
  const state = retained ?? local;
  const { status } = state;
  const view = status.value;
  const describe = options.describe ?? messageOf;
  const complete = useRef(onSuccess);
  complete.current = onSuccess;

  useLayoutEffect(() => {
    /** @param {T} result - The saved value */
    state.complete = result => complete.current?.(result);
    state.setPending = setPending;
    if (status.peek().busy) {
      setPending?.(true);
    }
    return () => {
      if (status.peek().busy) {
        setPending?.(false);
      }
      delete state.complete;
      delete state.setPending;
    };
  }, [state, setPending]);

  /** @param {() => Promise<unknown>} task - The action to run while locked
   * @param {HTMLFormElement|null} [form] - Submitted form */
  const run = async (task, form = null) => {
    if (status.peek().busy) {
      return;
    }

    state.setPending?.(true);
    status.value = { busy: true, errors: {}, error: null };
    try {
      const result = await task();
      const finish = state.complete;
      if (options.savesDraft) {
        form?.dispatchEvent(new Event('draftsaved', { bubbles: true }));
      }
      onSaved?.();
      await finish?.(result);
    } catch (caught) {
      status.value = {
        busy: true,
        errors: caught instanceof ApiError ? fieldErrors(caught.details) : {},
        error: describe(caught),
      };
    } finally {
      status.value = { ...status.peek(), busy: false };
      state.setPending?.(false);
    }
  };

  /** @param {SubmitEvent} event - The form's submit event */
  const onSubmit = event => {
    event.preventDefault();
    return run(action, /** @type {HTMLFormElement} */ (event.target));
  };

  return { ...view, onSubmit, run };
};

/** Reset editor history and dirty state only after persistence succeeds.
 * @param {() => Promise<void>} save - Write the document */
export const useDraftSubmit = save => useSubmit(save, { savesDraft: true });

/**
 * Form state as one object, with a change-handler factory per field, and an
 * update of the whole draft for a change that moves several fields at once.
 *
 * @template {Record<string, unknown>} T
 * @param {T} initial - The starting values
 * @param {string} [slot] - Slot name if the draft survives navigation
 * @returns {[T, <K extends keyof T>(key: K) => (value: T[K]) => void, (change: (current: T) => T) => void]}
 * The values, a factory of field change handlers, and the update
 */
export const useDraft = (initial, slot) => {
  const [draft, setDraft] = useDraftValue(slot, initial);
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
