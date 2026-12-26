/**
 * @import {
 *   EventErrorHandler,
 *   EventBusOptions,
 *   EventListener,
 *   VespiaryEvent,
 * } from './types.d.ts'
 */

/**
 * In-process bus. Listeners subscribe to an exact type, a prefix (`job.*`) or
 * everything (`*`). A throwing listener is reported through `onError` and
 * never breaks delivery to the others.
 */
export class EventBus {
  // Session hashes must never reach wildcard listeners or the public feed.
  /** @type {Set<(key: string) => void>} */
  #revocations = new Set();

  /**
   * @param {(key: string) => void} listener - Live access invalidation
   * @returns {() => boolean}
   * An unsubscribe callback reporting whether the listener was still present.
   */
  onRevocation(listener) {
    this.#revocations.add(listener);
    return () => this.#revocations.delete(listener);
  }

  /** @param {string} key - Revoked session, credential or token */
  revoke(key) {
    for (const listener of this.#revocations) {
      listener(key);
    }
  }

  /** @type {Map<string, Set<EventListener>>} */
  #listeners = new Map();

  /** @type {EventErrorHandler} */
  #onError;

  /**
   * Creates an empty bus.
   *
   * @param {EventBusOptions} [options] - Receives what a
   * listener throws
   */
  constructor(options = {}) {
    this.#onError = options.onError ?? (() => {});
  }

  /**
   * Subscribes to an exact type, a `prefix.*` or `*`.
   *
   * @param {string} pattern - The type pattern
   * @param {EventListener} listener - Called with each matching event
   * @returns {() => void} Unsubscribes the listener
   */
  on(pattern, listener) {
    const set = this.#listeners.get(pattern) ?? new Set();

    set.add(listener);
    this.#listeners.set(pattern, set);

    return () => this.off(pattern, listener);
  }

  /**
   * Removes a listener from the pattern it subscribed to; unknown ones are
   * ignored.
   *
   * @param {string} pattern - The pattern it subscribed to
   * @param {EventListener} listener - The listener to remove
   * @returns {void}
   */
  off(pattern, listener) {
    const set = this.#listeners.get(pattern);

    if (!set) {
      return;
    }

    set.delete(listener);

    if (set.size === 0) {
      this.#listeners.delete(pattern);
    }
  }

  /**
   * Delivers an event to the listeners of its type, its prefix and `*`.
   *
   * @param {string} type - The event type
   * @param {VespiaryEvent} event - The event
   * @returns {void}
   */
  emit(type, event) {
    const dot = type.indexOf('.');
    const patterns =
      dot > 0 ? [type, '*', `${type.slice(0, dot)}.*`] : [type, '*'];

    for (const pattern of patterns) {
      for (const listener of this.#listeners.get(pattern) ?? []) {
        try {
          listener(event);
        } catch (error) {
          this.#onError(error, event);
        }
      }
    }
  }

  /**
   * Waits for the first event matching a pattern and a predicate.
   *
   * @param {string} pattern - The type pattern
   * @param {(event: VespiaryEvent) => boolean} predicate - Accepts the event
   * to wait for
   * @param {number} timeoutMs - How long to wait
   * @returns {Promise<VespiaryEvent | null>} The event, or null on timeout
   */
  waitFor(pattern, predicate, timeoutMs) {
    /** @type {PromiseWithResolvers<VespiaryEvent | null>} */
    const { promise, resolve } = Promise.withResolvers();

    /**
     * Stops waiting and settles with the outcome.
     *
     * @param {VespiaryEvent | null} outcome - The event, or null on timeout
     * @returns {void}
     */
    const finish = outcome => {
      clearTimeout(timer);
      unsubscribe();
      resolve(outcome);
    };

    const timer = setTimeout(finish, timeoutMs, null);

    const unsubscribe = this.on(pattern, event => {
      if (predicate(event)) {
        finish(event);
      }
    });

    return promise;
  }

  /**
   * Counts subscribed listeners.
   *
   * @param {string} [pattern] - Only count this pattern's listeners
   * @returns {number} The number of listeners
   */
  listenerCount(pattern) {
    if (pattern) {
      return this.#listeners.get(pattern)?.size ?? 0;
    }

    return this.#listeners.values().reduce((total, set) => total + set.size, 0);
  }
}

/**
 * Creates an in-process event bus.
 *
 * @param {EventBusOptions} [options] - Receives what a
 * listener throws
 * @returns {EventBus} The bus
 */
export const createEventBus = options => new EventBus(options);
