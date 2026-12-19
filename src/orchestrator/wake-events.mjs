import { holdsWakes } from './guard.mjs';
import { wakePrompt } from './headless.mjs';

/** @import { HeadlessDriver } from './headless-driver.mjs' */

/** Keep direct messages until a turn runs, including across selection failures. */
export class HeadlessWakes {
  /** @type {string[]} Messages in the current or deferred turn. */
  #batch = [];

  /** @type {string[]} Events arriving while a turn is running or debouncing. */
  #queue = [];

  /** @type {NodeJS.Timeout | undefined} */
  #timer;

  /** @param {HeadlessDriver} driver - Active session */
  constructor(driver) {
    this.driver = driver;
  }

  /**
   * @param {string} line - Direct message, or empty for a guard pass
   * @param {boolean} manual - Send immediately when idle
   */
  wake(line, manual) {
    if (this.driver.runtime.session?.mode !== 'headless') {
      return;
    }
    if (manual && !this.driver.running) {
      this.#batch.push(line);
      this.retry();
      return;
    }
    if (line || !this.#queue.length) {
      this.#queue.push(line);
    }
    this.#schedule();
  }

  /** Retry on a guard tick, without a debounce loop during cooldown. */
  retry() {
    if (this.#batch.length) {
      const prompt =
        this.#batch.length === 1
          ? String(this.#batch[0])
          : wakePrompt(this.#batch);
      this.driver.startTurn(prompt, 'manual');
    }
  }

  /** @param {boolean} delivered - A turn carrying the batch actually ran */
  settled(delivered) {
    if (delivered) {
      this.#batch = [];
    }
    this.#schedule();
  }

  /** A stopped session must not pass its messages to another session. */
  clear() {
    this.#batch = [];
    this.#queue = [];
  }

  /** Stop the timer on leadership loss or shutdown. */
  halt() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Batch incoming events until the current turn has finished. */
  #schedule() {
    if (this.#timer || !this.driver.runtime.active || !this.#queue.length) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#flush();
    }, this.driver.wakeDebounceMs);
    this.#timer.unref?.();
  }

  /** A guard tick can submit decisions while events are being debounced. */
  async #flush() {
    const { driver } = this;
    const { runtime } = driver;
    try {
      await runtime.serial(async () => {
        if (runtime.session?.mode !== 'headless' || runtime.manualStop) {
          this.clear();
          return;
        }
        if (
          !runtime.active ||
          driver.running ||
          holdsWakes(runtime.guard.usageLimit, runtime.clock.now())
        ) {
          return;
        }

        // Ordinary events carry no caller data. Re-read pending work so both drivers
        // use the same batching, eligibility, and exact delivery receipts.
        this.#batch.push(...this.#queue.splice(0).filter(Boolean));
        if (this.#batch.length) {
          driver.startTurn(wakePrompt(this.#batch), 'event');
        } else {
          await driver.tick();
        }
      });
    } catch (err) {
      runtime.log.error({ err }, 'headless wake failed');
    }
  }
}
