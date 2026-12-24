import { TELEGRAM_API_ROOT } from './constants.mjs';

/** @import { Lane, StatusInfo } from './types.d.ts' */

/**
 * The Bot API server of a Telegram channel. The adapter and the rule that
 * keeps a stored bot token with its address both ask here, so the token goes
 * nowhere else.
 *
 * @param {Record<string, unknown> | undefined} options - Channel options
 * @returns {string} Its address, without a slash at the end
 */
export const telegramApiRoot = options =>
  String(options?.apiRoot || TELEGRAM_API_ROOT).replace(/\/+$/, '');

/**
 * Runs `task` and hands its failure to `onError`, so the result never rejects.
 *
 * @param {() => Promise<unknown>} task - Work to run
 * @param {(error: unknown) => void} onError - Receives the failure, if any
 * @returns {Promise<void>}
 */
export const settle = async (task, onError) => {
  try {
    await task();
  } catch (error) {
    onError(error);
  }
};

/**
 * Runs `task` without making the caller wait, handing any failure to
 * `onError` instead of leaving an unhandled rejection.
 *
 * @param {() => Promise<unknown>} task - Work to run in the background
 * @param {(error: unknown) => void} onError - Receives the failure, if any
 * @returns {void}
 */
export const runDetached = (task, onError) => {
  void settle(task, onError);
};

/**
 * Runs `task` once `previous` settled, handing its failure to `onError`: the
 * building block of ordered lanes.
 *
 * @param {Promise<void>} previous - The lane's tail when the task was queued;
 * never rejects
 * @param {() => Promise<unknown>} task - The task
 * @param {(error: unknown) => void} onError - Receives the task's failure
 * @returns {Promise<void>}
 */
export const runAfter = async (previous, task, onError) => {
  await previous;
  await settle(task, onError);
};

/**
 * Creates a lane that runs tasks strictly one after another. A failed task
 * goes to `onError` and never blocks the tasks queued behind it.
 *
 * @param {(error: unknown) => void} onError - Receives each task's failure
 * @returns {Lane} The lane
 */
export const createLane = onError => {
  /** @type {Promise<void>} */
  let tail = Promise.resolve();

  return {
    /**
     * Queues a task behind every task queued before it.
     *
     * @param {() => Promise<unknown>} task - The task
     * @returns {Promise<void>}
     */
    run(task) {
      tail = runAfter(tail, task, onError);

      return tail;
    },

    /**
     * Waits for every task queued so far.
     *
     * @returns {Promise<void>}
     */
    idle() {
      return tail;
    },
  };
};

/**
 * Wraps `pass` so concurrent callers share the running pass, and a call that
 * arrives during a pass schedules exactly one more pass after it.
 *
 * @param {() => Promise<void>} pass - One full pass of the work
 * @returns {() => Promise<void>} Starts or joins the current run
 */
export const createCoalescedRunner = pass => {
  /** @type {Promise<void> | null} */
  let inFlight = null;
  let again = false;

  /**
   * Runs passes until no call asked for another one.
   *
   * @returns {Promise<void>}
   */
  const loop = async () => {
    try {
      do {
        again = false;
        await pass();
      } while (again);
    } finally {
      inFlight = null;
    }
  };

  return () => {
    if (inFlight) {
      again = true;

      return inFlight;
    }

    inFlight = loop();

    return inFlight;
  };
};

/**
 * Wraps `run` so concurrent callers share the pass already running instead
 * of starting a second one.
 *
 * @param {() => Promise<void>} run - One pass of the work
 * @returns {{ run: () => Promise<void>, idle: () => Promise<void> }} The shared runner
 */
export const createSharedRunner = run => {
  /** @type {Promise<void> | null} */
  let inFlight = null;

  /**
   * Runs one pass and forgets it when it ends.
   *
   * @returns {Promise<void>}
   */
  const once = async () => {
    try {
      await run();
    } finally {
      inFlight = null;
    }
  };

  return {
    /** Starts or joins the current pass. */
    run() {
      inFlight ??= once();
      return inFlight;
    },
    /** Waits for the current pass to finish persisting its results. */
    async idle() {
      await inFlight;
    },
  };
};

/**
 * Drops the oldest entries of an insertion-ordered set or map until at most
 * `limit` remain, so it can serve as a bounded memory.
 *
 * @template T
 * @param {Set<T> | Map<T, unknown>} collection - Set or map to trim in place
 * @param {number} limit - Most entries kept
 * @returns {void}
 */
export const trimOldest = (collection, limit) => {
  for (const key of collection.keys()) {
    if (collection.size <= limit) {
      return;
    }

    collection.delete(key);
  }
};

/** What a status change is about; `since` and `account` ride along. */
const STATUS_KEYS = /** @type {const} */ ([
  'status',
  'detail',
  'reason',
  'linked',
]);

/**
 * Whether two statuses say the same, so the second need not be announced or
 * recorded: the same status, detail, reason and linked device.
 *
 * @param {StatusInfo} a - One status
 * @param {StatusInfo} b - The other
 * @returns {boolean} True when nothing that matters changed
 */
export const sameStatus = (a, b) =>
  STATUS_KEYS.every(key => (a[key] ?? null) === (b[key] ?? null));
