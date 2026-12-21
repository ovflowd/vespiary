import { signal } from '@preact/signals';

import { api } from './api.mjs';
import {
  STATUS_DEBOUNCE_MS,
  STATUS_EVENTS,
  STATUS_POLL_MS,
} from './constants.mjs';
import { subscribe } from './live.mjs';

/** @import { Status } from '../types.d.ts' */

/**
 * GET /status, shared by the navigation badges and the overview; kept fresh by
 * live events.
 */
export const status = signal(/** @type {Status | null} */ (null));

/** Bumped by `stopStatus`, so a reply that lands after it is dropped. */
let generation = 0;
/** @type {(() => void) | undefined} */
let unsubscribe;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let timer;
/** @type {ReturnType<typeof setInterval> | undefined} */
let poll;

/**
 * Fetches GET /status into `status`. Failures keep the last value: the overview
 * shows its own error.
 *
 * @returns {Promise<void>}
 */
export const refreshStatus = async () => {
  const current = generation;
  try {
    const next = await api.get('/status');
    if (current === generation) {
      status.value = next;
    }
  } catch {
    // The badges keep their last value.
  }
};

/**
 * Starts keeping `status` fresh: after matching live events (debounced) and on
 * a slow poll. Runs once until `stopStatus`.
 *
 * @returns {void}
 */
export const trackStatus = () => {
  if (poll !== undefined) {
    return;
  }

  void refreshStatus();
  unsubscribe = subscribe(STATUS_EVENTS, () => {
    clearTimeout(timer);
    timer = setTimeout(() => void refreshStatus(), STATUS_DEBOUNCE_MS);
  });
  poll = setInterval(() => {
    if (document.visibilityState === 'visible') {
      void refreshStatus();
    }
  }, STATUS_POLL_MS);
};

/**
 * Stops keeping `status` fresh and forgets it, e.g. on sign-out, so the login
 * page polls nothing and the next person starts with no counts.
 *
 * @returns {void}
 */
export const stopStatus = () => {
  generation += 1;
  unsubscribe?.();
  unsubscribe = undefined;
  clearTimeout(timer);
  clearInterval(poll);
  poll = undefined;
  status.value = null;
};
