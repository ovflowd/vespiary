import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

import { LIVE_RELOAD_DEBOUNCE_MS } from './constants.mjs';
import { subscribe } from './live.mjs';

/** @import { Resource, ResourceOptions } from '../types.d.ts' */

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
