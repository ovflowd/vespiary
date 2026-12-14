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

let started = false;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let timer;

/**
 * Fetches GET /status into `status`. Failures keep the last value: the overview
 * shows its own error.
 *
 * @returns {Promise<void>}
 */
export const refreshStatus = async () => {
  try {
    status.value = await api.get('/status');
  } catch {
    // The badges keep their last value.
  }
};

/**
 * Starts keeping `status` fresh: after matching live events (debounced) and on
 * a slow poll. Runs once.
 *
 * @returns {void}
 */
export const trackStatus = () => {
  if (started) {
    return;
  }

  started = true;
  void refreshStatus();
  subscribe(STATUS_EVENTS, () => {
    clearTimeout(timer);
    timer = setTimeout(() => void refreshStatus(), STATUS_DEBOUNCE_MS);
  });
  setInterval(() => {
    if (document.visibilityState === 'visible') {
      void refreshStatus();
    }
  }, STATUS_POLL_MS);
};
