import { signal } from '@preact/signals';

import { api } from './api.mjs';
import { EVENT_TYPES, LIVE_LATE_MS, LIVE_RETRY_MS } from './constants.mjs';

/** @import { ConnectionState, LiveEvent, LiveStream } from '../types.d.ts' */

/**
 * `connecting` until the stream opens or while it comes back, `open` while
 * live, `offline` after it was refused or did not come back at the first try.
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
/** @type {Set<{ patterns: string[], fn: (event: LiveEvent) => void }>} */
const subscribers = new Set();
/** @type {Set<() => void>} */
const reopenListeners = new Set();
/** When the stream was first asked for, since the page load or the sign-in. */
let asked = 0;
/** Whether it was open since then. */
let opened = false;
/**
 * The last event id of the stream before, after which the next one goes on.
 *
 * @type {string | undefined}
 */
let last;
/** @type {LiveStream | null} */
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
 * Hands one event of the stream to every matching subscriber. A change signal
 * goes by its area, so a page follows `changed.account` and no other area.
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

  const type =
    event.type === 'data.changed' ? `changed.${event.data.area}` : event.type;

  for (const subscriber of subscribers) {
    if (subscriber.patterns.some(pattern => matches(type, pattern))) {
      subscriber.fn(event);
    }
  }
};

/**
 * Closes the stream, if one is open, and keeps where it was.
 *
 * @returns {void}
 */
const closeSource = () => {
  clearTimeout(retryTimer);
  retryTimer = undefined;
  last = source?.last ?? last;
  source?.close();
  source = null;
};

/**
 * Tracks the stream's state; when it is refused, reports the drop and retries
 * after a pause.
 *
 * @param {LiveStream} stream - The stream just opened
 * @returns {void}
 */
const watchStream = stream => {
  stream.addEventListener('open', () => {
    connection.value = 'open';
    // Without an id the daemon does not replay what came before the opening.
    const missed = opened || Date.now() - asked > LIVE_LATE_MS;
    opened = true;

    if (missed) {
      for (const listener of reopenListeners) {
        listener();
      }
    }
  });
  stream.addEventListener('error', () => {
    if (stream.readyState !== EventSource.CLOSED) {
      connection.value =
        opened && connection.value !== 'open' ? 'offline' : 'connecting';

      return;
    }

    connection.value = 'offline';
    closeSource();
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
    // Also in the pause before a retry, whose timer closing drops.
    resumeOnShow = source !== null || retryTimer !== undefined;
    closeSource();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted && resumeOnShow) {
      connectLive({ dropped: onDropped });
    }
  });
};

/**
 * Opens the shared /events stream. A lost one comes back by itself (sending its
 * last event id, so the server replays what was missed); when it is refused,
 * `dropped` runs (the session may have expired) and we retry after a pause.
 *
 * @param {{ dropped?: () => void }} [options] - Called each time the stream is
 * refused
 * @returns {void}
 */
export const connectLive = (options = {}) => {
  onDropped = options.dropped;
  bindLifecycle();

  if (source) {
    return;
  }

  clearTimeout(retryTimer);
  asked ||= Date.now();
  const stream = api.stream('/events', last);
  source = stream;
  connection.value = 'connecting';
  watchStream(stream);

  for (const type of EVENT_TYPES) {
    stream.addEventListener(type, dispatch);
  }
};

/**
 * Closes the stream (on sign-out or when the app unmounts). The next one counts
 * as the first again.
 *
 * @returns {void}
 */
export const disconnectLive = () => {
  closeSource();
  asked = 0;
  opened = false;
  last = undefined;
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

/**
 * Calls `fn` whenever the stream opens again, or for the first time but late:
 * events may have been missed until then, and not every opening replays them.
 *
 * @param {() => void} fn - Runs on every opening but a first one in time
 * @returns {() => boolean} Unsubscribes again
 */
export const onReopen = fn => {
  reopenListeners.add(fn);

  return () => reopenListeners.delete(fn);
};
