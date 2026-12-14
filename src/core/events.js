/**
 * @typedef {object} VespiaryEvent
 * @property {number} id          events table id
 * @property {number} at
 * @property {string} type
 * @property {string} nodeId
 * @property {string | null} subjectKind
 * @property {string | null} subjectId
 * @property {Record<string, unknown>} data
 * @property {boolean} [remote]   true when tailed from another cluster node
 */

/** @typedef {(event: VespiaryEvent) => void} EventListener */

export const EVENT_TYPES = Object.freeze([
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
]);

/**
 * In-process bus. Listeners subscribe to an exact type, a prefix (`job.*`) or everything (`*`).
 * A throwing listener is reported through `onError` and never breaks delivery to the others.
 */
export class EventBus {
  /** @type {Map<string, Set<EventListener>>} */
  #listeners = new Map();
  /** @type {(error: unknown, event: VespiaryEvent) => void} */
  #onError;

  /** @param {{ onError?: (error: unknown, event: VespiaryEvent) => void }} [options] */
  constructor(options = {}) {
    this.#onError = options.onError ?? (() => {});
  }

  /**
   * @param {string} pattern
   * @param {EventListener} listener
   * @returns {() => void} unsubscribe
   */
  on(pattern, listener) {
    let set = this.#listeners.get(pattern);
    if (!set) {
      set = new Set();
      this.#listeners.set(pattern, set);
    }
    set.add(listener);
    return () => this.off(pattern, listener);
  }

  /**
   * @param {string} pattern
   * @param {EventListener} listener
   */
  off(pattern, listener) {
    const set = this.#listeners.get(pattern);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) this.#listeners.delete(pattern);
  }

  /**
   * @param {string} type
   * @param {VespiaryEvent} event
   */
  emit(type, event) {
    const dot = type.indexOf(".");
    const patterns = [type, "*"];
    if (dot > 0) patterns.push(`${type.slice(0, dot)}.*`);
    for (const pattern of patterns) {
      const set = this.#listeners.get(pattern);
      if (!set) continue;
      for (const listener of set) {
        try {
          listener(event);
        } catch (error) {
          this.#onError(error, event);
        }
      }
    }
  }

  /**
   * Resolves with the first event matching `pattern` and `predicate`, or null after `timeoutMs`.
   * @param {string} pattern
   * @param {(event: VespiaryEvent) => boolean} predicate
   * @param {number} timeoutMs
   * @returns {Promise<VespiaryEvent | null>}
   */
  waitFor(pattern, predicate, timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        unsubscribe();
        resolve(null);
      }, timeoutMs);
      const unsubscribe = this.on(pattern, (event) => {
        if (!predicate(event)) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(event);
      });
    });
  }

  /** @param {string} [pattern] */
  listenerCount(pattern) {
    if (pattern) return this.#listeners.get(pattern)?.size ?? 0;
    let total = 0;
    for (const set of this.#listeners.values()) total += set.size;
    return total;
  }
}

/** @param {{ onError?: (error: unknown, event: VespiaryEvent) => void }} [options] */
export function createEventBus(options) {
  return new EventBus(options);
}
