import { signal } from "@preact/signals";

import { api } from "./api.js";

/** Kept equal to EVENT_TYPES in src/core/events.js (a test checks): EventSource only delivers named events. */
export const EVENT_TYPES = [
  "job.queued",
  "job.leased",
  "job.started",
  "job.progress",
  "job.succeeded",
  "job.failed",
  "job.requeued",
  "job.parked",
  "job.cancelled",
  "job.moved",
  "job.updated",
  "queue.cleared",
  "request.posted",
  "request.replied",
  "request.closed",
  "approval.requested",
  "approval.decided",
  "approval.expired",
  "board.updated",
  "orchestrator.state",
  "orchestrator.nudged",
  "orchestrator.restarted",
  "node.joined",
  "node.left",
  "node.draining",
  "leader.changed",
  "settings.changed",
  "messaging.status",
  "messaging.inbound",
  "messaging.notify",
  "alert",
];

/**
 * @typedef {object} LiveEvent
 * @property {number} id
 * @property {number} at
 * @property {string} type
 * @property {string} nodeId
 * @property {{ kind: string, id: string } | null} subject
 * @property {Record<string, any>} data
 */

/** `connecting` until the stream opens, `open` while live, `offline` after the browser gave up. */
export const connection = signal(/** @type {'connecting' | 'open' | 'offline'} */ ("connecting"));
/** The most recent `alert` events, newest first. */
export const alerts = signal(/** @type {LiveEvent[]} */ ([]));

/** @type {Set<{ patterns: string[], fn: (event: LiveEvent) => void }>} */
const subscribers = new Set();
/** @type {EventSource | null} */
let source = null;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let retryTimer;
/** @type {(() => void) | null} */
let onDropped = null;
let lifecycleBound = false;
let resumeOnShow = false;

/**
 * @param {string} type
 * @param {string} pattern  exact type, `prefix.*` or `*`
 */
export function matches(type, pattern) {
  if (pattern === "*") return true;
  if (pattern.endsWith(".*")) return type.startsWith(pattern.slice(0, -1));
  return type === pattern;
}

/** @param {MessageEvent} message */
function dispatch(message) {
  /** @type {LiveEvent} */
  let event;
  try {
    event = JSON.parse(message.data);
  } catch {
    return;
  }
  if (event.type === "alert") alerts.value = [event, ...alerts.value].slice(0, 20);
  for (const subscriber of subscribers) {
    if (subscriber.patterns.some((pattern) => matches(event.type, pattern))) subscriber.fn(event);
  }
}

/**
 * Opens the shared /events stream. The browser reconnects by itself (sending Last-Event-ID so the server replays
 * what was missed); when it gives up, `dropped` runs (the session may have expired) and we retry after a pause.
 * @param {{ dropped?: () => void }} [options]
 */
export function connectLive(options = {}) {
  onDropped = options.dropped ?? null;
  bindLifecycle();
  if (source) return;
  clearTimeout(retryTimer);
  const stream = api.stream("/events");
  source = stream;
  connection.value = "connecting";
  stream.addEventListener("open", () => {
    connection.value = "open";
  });
  stream.addEventListener("error", () => {
    if (stream.readyState !== EventSource.CLOSED) {
      connection.value = "connecting";
      return;
    }
    connection.value = "offline";
    stream.close();
    source = null;
    onDropped?.();
    retryTimer = setTimeout(() => connectLive({ dropped: onDropped ?? undefined }), 5000);
  });
  for (const type of EVENT_TYPES) stream.addEventListener(type, dispatch);
}

/**
 * A page kept in the back/forward cache keeps its streams open, and browsers allow only six connections per host
 * over HTTP/1.1: a few navigations away and back would starve every later request. Close on pagehide, reopen when
 * the page is shown again.
 */
function bindLifecycle() {
  if (lifecycleBound) return;
  lifecycleBound = true;
  window.addEventListener("pagehide", () => {
    resumeOnShow = source !== null;
    clearTimeout(retryTimer);
    source?.close();
    source = null;
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && resumeOnShow) connectLive({ dropped: onDropped ?? undefined });
  });
}

export function disconnectLive() {
  clearTimeout(retryTimer);
  source?.close();
  source = null;
  connection.value = "connecting";
}

/**
 * @param {string | string[]} patterns
 * @param {(event: LiveEvent) => void} fn
 * @returns {() => void} unsubscribe
 */
export function subscribe(patterns, fn) {
  const entry = { patterns: [patterns].flat(), fn };
  subscribers.add(entry);
  return () => subscribers.delete(entry);
}
