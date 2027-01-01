import { stopTimers, withTimeout } from '#core/schedule.mjs';

import { STOP_TIMEOUT_MS } from './constants.mjs';

/** @import { Logger } from 'pino' */

/**
 * The daemon's ordered teardown: timers are stopped first, waiting for the
 * runs under way, then cleanups run in reverse order of registration. A
 * failing step is logged and the rest still run; running it twice does nothing.
 */
export class Shutdown {
  #log;
  #begin;

  /** @type {(() => unknown)[]} */
  #cleanups = [];

  /** @type {NodeJS.Timeout[]} */
  #timers = [];

  #done = false;

  /**
   * Creates an empty teardown.
   *
   * @param {Logger} log - Where shutdown progress and failures go
   * @param {() => void} [begin] - Called when the teardown begins
   */
  constructor(log, begin) {
    this.#log = log;
    this.#begin = begin;
  }

  /**
   * Registers a cleanup to run before every one registered earlier.
   *
   * @param {() => unknown} cleanup - The cleanup, possibly async
   * @returns {void}
   */
  defer(cleanup) {
    this.#cleanups.push(cleanup);
  }

  /**
   * Registers a cleanup to run after every other one.
   *
   * @param {() => unknown} cleanup - The cleanup, possibly async
   * @returns {void}
   */
  deferLast(cleanup) {
    this.#cleanups.unshift(cleanup);
  }

  /**
   * Registers a timer to stop before any cleanup runs.
   *
   * @param {NodeJS.Timeout} timer - The interval
   * @returns {void}
   */
  track(timer) {
    this.#timers.push(timer);
  }

  /**
   * Tears everything down, once.
   *
   * @param {string} [reason] - Why, for the log
   * @returns {Promise<void>}
   */
  async run(reason = 'stop') {
    if (this.#done) {
      return;
    }

    this.#done = true;
    this.#log.info({ reason }, 'shutting down');
    this.#begin?.();

    await withTimeout(stopTimers(this.#timers), STOP_TIMEOUT_MS);

    for (const cleanup of this.#cleanups.splice(0).toReversed()) {
      try {
        await cleanup();
      } catch (error) {
        this.#log.error({ err: error }, 'shutdown step failed');
      }
    }

    this.#log.info('stopped');
  }
}
