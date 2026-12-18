import { signal } from '@preact/signals';

import { api } from './api.mjs';
import { ALERTS_KEPT, EVENT_TYPES, LIVE_RETRY_MS } from './constants.mjs';

/** @import { ConnectionState, LiveEvent } from '../types.d.ts' */

/**
 * `connecting` until the stream opens, `open` while live, `offline` after the
 * browser gave up.
 */
export const connection = signal(/** @type {ConnectionState} */ ('connecting'));
/**
 * How each state of the stream reads, in the same words wherever the
 * dashboard shows it.
 */
export const CONNECTION_TEXT = Object.freeze({
  connecting: 'Reconnecting…',
  open: 'Live',
  offline: 'Offline',
});
/** The most recent `alert` events, newest first. */
export const alerts = signal(/** @type {LiveEvent[]} */ ([]));

/** @type {Set<{ patterns: string[], fn: (event: LiveEvent) => void }>} */
const subscribers = new Set();
/** @type {EventSource | null} */
let source = null;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let retryTimer;
/** @type {(() => void) | undefined} */
let onDropped;
let lifecycleBound = false;
let resumeOnShow = false;

/**
 * Whether an event type matches a subscription pattern.
 *
 * @param {string} type - Event type, e.g. `job.failed`
 * @param {string} pattern - Exact type, `prefix.*` or `*`
 * @returns {boolean} True when the pattern covers the type
 */
export const matches = (type, pattern) => {
  if (pattern === '*') {
    return true;
  }

  if (pattern.endsWith('.*')) {
    return type.startsWith(pattern.slice(0, -1));
  }

  return type === pattern;
};

/**
 * Hands one event of the stream to the alert list and to every matching
 * subscriber.
 *
 * @param {MessageEvent} message - A named event of the stream, its data the
 * JSON event
 * @returns {void}
 */
const dispatch = message => {
  /** @type {LiveEvent} */
  let event;
  try {
    event = JSON.parse(message.data);
  } catch {
    return;
  }

  if (event.type === 'alert') {
    alerts.value = [event, ...alerts.value].slice(0, ALERTS_KEPT);
  }

  for (const subscriber of subscribers) {
    if (subscriber.patterns.some(pattern => matches(event.type, pattern))) {
      subscriber.fn(event);
    }
  }
};

/**
 * Closes the stream, if one is open.
 *
 * @returns {void}
 */
const closeSource = () => {
  clearTimeout(retryTimer);
  source?.close();
  source = null;
};

/**
 * Tracks the stream's state; when the browser gives up, reports the drop and
 * retries after a pause.
 *
 * @param {EventSource} stream - The stream just opened
 * @returns {void}
 */
const watchStream = stream => {
  stream.addEventListener('open', () => {
    connection.value = 'open';
  });
  stream.addEventListener('error', () => {
    if (stream.readyState !== EventSource.CLOSED) {
      connection.value = 'connecting';

      return;
    }

    connection.value = 'offline';
    stream.close();
    source = null;
    onDropped?.();
    retryTimer = setTimeout(
      () => connectLive({ dropped: onDropped }),
      LIVE_RETRY_MS
    );
  });
};

/**
 * A page kept in the back/forward cache keeps its streams open, and browsers
 * allow only six connections per host over HTTP/1.1: a few navigations away and
 * back would starve every later request. Close on pagehide, reopen when the
 * page is shown again.
 *
 * @returns {void}
 */
const bindLifecycle = () => {
  if (lifecycleBound) {
    return;
  }

  lifecycleBound = true;
  window.addEventListener('pagehide', () => {
    resumeOnShow = source !== null;
    closeSource();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted && resumeOnShow) {
      connectLive({ dropped: onDropped });
    }
  });
};

/**
 * Opens the shared /events stream. The browser reconnects by itself (sending
 * Last-Event-ID so the server replays what was missed); when it gives up,
 * `dropped` runs (the session may have expired) and we retry after a pause.
 *
 * @param {{ dropped?: () => void }} [options] - Called each time the browser
 * gives up on the stream
 * @returns {void}
 */
export const connectLive = (options = {}) => {
  onDropped = options.dropped;
  bindLifecycle();

  if (source) {
    return;
  }

  clearTimeout(retryTimer);
  const stream = api.stream('/events');
  source = stream;
  connection.value = 'connecting';
  watchStream(stream);

  for (const type of EVENT_TYPES) {
    stream.addEventListener(type, dispatch);
  }
};

/**
 * Closes the stream (on sign-out or when the app unmounts).
 *
 * @returns {void}
 */
export const disconnectLive = () => {
  closeSource();
  connection.value = 'connecting';
};

/**
 * Calls `fn` for every live event matching one of `patterns`.
 *
 * @param {string | string[]} patterns - Exact types, `prefix.*` or `*`
 * @param {(event: LiveEvent) => void} fn - Receives each matching event
 * @returns {() => boolean} Unsubscribes again
 */
export const subscribe = (patterns, fn) => {
  const entry = { patterns: [patterns].flat(), fn };
  subscribers.add(entry);

  return () => subscribers.delete(entry);
};
