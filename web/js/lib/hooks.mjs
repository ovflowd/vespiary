import { useEffect, useState } from 'preact/hooks';

import { ApiError, fieldErrors } from './api.mjs';
import {
  LIVE_RELOAD_DEBOUNCE_MS,
  LIVE_RELOAD_MAX_WAIT_MS,
  LIVE_REOPEN_SPREAD_MS,
  TICK_MS,
} from './constants.mjs';
import { debounced } from './debounce.mjs';
import { useDraftValue } from './draft-scope.mjs';
import { onReopen, subscribe } from './live.mjs';

/** @import { Resource, ResourceOptions, Submission } from '../types.d.ts' */

/**
 * Calls `refresh` (debounced) when a live event matching one of `events`
 * arrives, and once after the stream opened again, for what was missed.
 *
 * @param {string[]} events - Live event patterns
 * @param {number} quietMs - Quiet time before refreshing
 * @param {() => Promise<void>} refresh - Loads the data again
 * @returns {() => void} Stops it, and drops a refresh that is still waiting
 */
export const followLive = (events, quietMs, refresh) => {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let catchUp;
  const { call, cancel } = debounced(
    () => {
      // A replayed event got here first: this refresh covers the gap too.
      clearTimeout(catchUp);
      void refresh();
    },
    { quietMs, maxMs: LIVE_RELOAD_MAX_WAIT_MS }
  );
  const unsubscribe = subscribe(events, call);
  const stopReopen = onReopen(() => {
    clearTimeout(catchUp);
    catchUp = setTimeout(call, Math.random() * LIVE_REOPEN_SPREAD_MS);
  });

  return () => {
    unsubscribe();
    stopReopen();
    clearTimeout(catchUp);
    cancel();
  };
};

/**
 * Keeps a refresh that comes while the tab is hidden until it is shown.
 *
 * @param {() => Promise<void>} refresh - Loads the data again
 * @returns {{ call: () => Promise<void>, stop: () => void }} Refreshes now or
 * then, and stops waiting
 */
const onceShown = refresh => {
  let waiting = false;
  /** Refreshes a tab in view, and notes it for a hidden one. */
  const call = async () => {
    waiting = document.visibilityState === 'hidden';
    if (!waiting) {
      await refresh();
    }
  };
  /** Catches up once the tab is shown. */
  const show = () => {
    if (waiting) {
      void call();
    }
  };
  /** Stops waiting. */
  const stop = () => document.removeEventListener('visibilitychange', show);
  document.addEventListener('visibilitychange', show);

  return { call, stop };
};

/**
 * Calls `reload` as `followLive` does while the component is mounted.
 *
 * @param {ResourceOptions} options - Live event patterns, the quiet time before
 * reloading, and whether a hidden tab waits until it is shown
 * @param {() => Promise<void>} reload - Refresh function
 * @returns {void}
 */
const useLiveReload = (
  { events, whenShown, debounceMs = LIVE_RELOAD_DEBOUNCE_MS },
  reload
) => {
  const key = events?.join(',') ?? '';
  useEffect(() => {
    if (!key) {
      return undefined;
    }

    const shown = whenShown ? onceShown(reload) : null;
    const stop = followLive(key.split(','), debounceMs, shown?.call ?? reload);

    return () => {
      stop();
      shown?.stop();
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
  useLiveReload(options, refresh);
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
    setData(value);
    setError(null);
    setLoading(false);
    // A load that is still running may have read the data before the write.
    if (controller.current) {
      void reload();
    }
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
