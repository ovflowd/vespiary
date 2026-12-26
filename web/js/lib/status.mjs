import { signal } from '@preact/signals';

import { api } from './api.mjs';
import {
  STATUS_DEBOUNCE_MS,
  STATUS_EVENTS,
  STATUS_POLL_MS,
} from './constants.mjs';
import { followLive } from './use-resource.mjs';

/** @import { Status } from '../types.d.ts' */

/**
 * GET /status, shared by the navigation badges and the overview; kept fresh by
 * live events.
 */
export const status = signal(/** @type {Status | null} */ (null));

/** How many times the status was asked for. */
let asked = 0;
/** The newest request whose reply was applied. Older replies are dropped. */
let applied = 0;
/** @type {(() => void) | undefined} */
let unfollow;
/** @type {ReturnType<typeof setInterval> | undefined} */
let poll;

/**
 * Fetches GET /status into `status`. Requests can overlap, and an older reply
 * never replaces a newer one. Failures keep the last value: the overview shows
 * its own error.
 *
 * @returns {Promise<void>}
 */
export const refreshStatus = async () => {
  asked += 1;
  const request = asked;
  try {
    const next = await api.get('/status');
    if (request > applied) {
      applied = request;
      status.value = next;
    }
  } catch {
    // The badges keep their last value.
  }
};

/**
 * Starts keeping `status` fresh: after matching live events (debounced), after
 * the stream opened again and on a slow poll. Runs once until `stopStatus`.
 *
 * @returns {void}
 */
export const trackStatus = () => {
  if (poll !== undefined) {
    return;
  }

  void refreshStatus();
  unfollow = followLive(STATUS_EVENTS, STATUS_DEBOUNCE_MS, refreshStatus);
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
  // Replies still on their way belong to who signed out.
  applied = asked;
  unfollow?.();
  unfollow = undefined;
  clearInterval(poll);
  poll = undefined;
  status.value = null;
};
