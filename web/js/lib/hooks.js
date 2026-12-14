import { useCallback, useEffect, useRef, useState } from "preact/hooks";

import { subscribe } from "./live.js";

/**
 * @template T
 * @typedef {object} Resource
 * @property {T | undefined} data
 * @property {Error | null} error
 * @property {boolean} loading   true only until the first answer; later refreshes keep showing the old data
 * @property {() => Promise<void>} reload
 */

/**
 * Loads data and keeps it fresh: reloads when `deps` change, when a matching live event arrives (debounced), and
 * optionally on an interval.
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} loader
 * @param {unknown[]} deps
 * @param {{ events?: string[], intervalMs?: number, debounceMs?: number }} [options]
 * @returns {Resource<T>}
 */
export function useResource(loader, deps, options = {}) {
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
      if (current.signal.aborted) return;
      setData(result);
      setError(null);
    } catch (caught) {
      if (current.signal.aborted) return;
      setError(/** @type {Error} */ (caught));
    } finally {
      if (!current.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    setData(undefined);
    void reload();
    return () => controller.current?.abort();
  }, deps);

  const events = options.events?.join(",") ?? "";
  useEffect(() => {
    if (!events) return undefined;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const unsubscribe = subscribe(events.split(","), () => {
      clearTimeout(timer);
      timer = setTimeout(() => void reload(), options.debounceMs ?? 300);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [events]);

  useEffect(() => {
    if (!options.intervalMs) return undefined;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void reload();
    }, options.intervalMs);
    return () => clearInterval(timer);
  }, [options.intervalMs]);

  return { data, error, loading, reload };
}

/** Re-renders every `ms` so relative times ("3 min ago") stay right. */
export function useTick(ms = 30_000) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((value) => value + 1), ms);
    return () => clearInterval(timer);
  }, [ms]);
}
