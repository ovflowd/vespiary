import { randomUUID } from 'node:crypto';

import { BODY_LIMIT } from '#api/constants.mjs';
import { every, stopTimers } from '#core/schedule.mjs';

import {
  MAX_RECORDS,
  RECORD_BATCH_MS,
  RECORD_BATCH_SIZE,
  RECORD_BATCH_TRIES,
  RECORD_BUFFER_MAX,
} from './constants.mjs';

/**
 * @import {
 *   RecordBatch,
 *   RecordBatchOptions,
 *   RecordBatchState,
 *   UsageRecorder,
 *   WaitingBatch,
 * } from './record-types.d.ts'
 */

/** @param {RecordBatchState} state - What waits
 * @returns {number} How many records, without those being sent */
const size = state => state.usage.size + state.samples.length;

/**
 * Takes what waits, as much as one message holds, and numbers it.
 *
 * @param {RecordBatchState} state - What waits
 * @returns {WaitingBatch | null} The batch, or null without records
 */
const take = state => {
  if (!size(state)) {
    return null;
  }

  let count = 0;
  let bytes = 0;
  /** @param {Record<string, unknown>} record - The next one
   * @returns {boolean} Whether it still goes into this message */
  const fits = record => {
    count++;
    bytes += Buffer.byteLength(JSON.stringify(record));

    return count === 1 || (count <= state.limit && bytes <= BODY_LIMIT / 2);
  };
  /** @type {WaitingBatch} */
  const batch = {
    seq: ++state.seq,
    usage: new Map(),
    samples: [],
    failures: 0,
  };

  for (const [key, report] of state.usage) {
    if (!fits(report)) {
      break;
    }
    batch.usage.set(key, report);
    state.usage.delete(key);
  }

  const after = state.samples.findIndex(sample => !fits(sample));
  batch.samples = state.samples.splice(
    0,
    after === -1 ? state.samples.length : after
  );

  return batch;
};

/**
 * Sends a batch. One the receiver can never take is given up, so that it does
 * not hold back everything after it.
 *
 * @param {RecordBatchState} state - How to send, and as whom
 * @param {WaitingBatch} batch - What waits
 * @returns {Promise<boolean>} Whether it is done with
 */
const deliver = async (state, batch) => {
  try {
    await state.send({
      start: state.id,
      seq: batch.seq,
      sentAt: state.now(),
      usage: [...batch.usage.values()],
      samples: batch.samples,
    });
  } catch (error) {
    const { code } = /** @type {{ code?: string }} */ (error);
    batch.failures++;
    const refused =
      code === 'E_INVALID' ||
      (code === 'E_INTERNAL' && batch.failures >= RECORD_BATCH_TRIES);
    state.log?.[refused ? 'warn' : 'debug'](
      { err: error, records: batch.usage.size + batch.samples.length },
      refused
        ? 'dropped usage and samples that were refused'
        : 'usage and samples wait to be sent'
    );

    return refused;
  }

  return true;
};

/**
 * Sends what waits: a batch that waited before, the records collected since,
 * in as many batches as they take, and more while enough are left for another.
 *
 * @param {RecordBatchState} state - What waits
 * @returns {Promise<void>}
 */
const drain = async state => {
  if (!state.supported()) {
    state.usage.clear();
    state.samples.length = 0;
    state.waiting = null;

    return;
  }

  // What waits now all goes: an ended job's records are skipped, so none may
  // stay behind when its result is about to be sent.
  let due = size(state);
  let more = true;

  while (more) {
    const again = state.waiting !== null;

    if (!again) {
      const before = size(state);
      state.waiting = take(state);
      due -= before - size(state);
    }

    if (!state.waiting) {
      return;
    }

    const done = await deliver(state, state.waiting);

    if (!done) {
      return;
    }
    state.waiting = null;
    // What was collected behind an old batch is due as well.
    more = again || due > 0 || size(state) >= RECORD_BATCH_SIZE;
  }
};

/** @param {RecordBatchState} state - What waits
 * @param {Promise<void>} previous - The run under way
 * @returns {Promise<void>} When this run is over */
const next = async (state, previous) => {
  await previous;
  state.running = /** @type {Promise<void>} */ (state.queued);
  state.queued = null;
  await drain(state);
};

/**
 * One run at a time, and at most one waiting for it.
 *
 * @param {RecordBatchState} state - What waits
 * @returns {Promise<void>} When what waits now was tried
 */
const flush = state => {
  state.queued ??= next(state, state.running);

  return state.queued;
};

/** @param {RecordBatchState} state - What waits
 * @returns {boolean} Whether a record may wait */
const collects = state => state.timer !== undefined && state.supported();

/** Sends without waiting for the time once enough records wait.
 * @param {RecordBatchState} state - What waits */
const added = state => {
  if (!state.waiting && size(state) >= RECORD_BATCH_SIZE) {
    void flush(state);
  }
};

/**
 * @param {RecordBatchState} state - What waits
 * @returns {UsageRecorder} Where this node's usage goes
 */
const usageRecorder = state => ({
  /** @returns {Promise<void>} */
  flush: () => flush(state),

  /**
   * @param {any} report - A job's usage
   * @param {{ later?: boolean }} [options] - Whether it may wait
   * @returns {Promise<string | null>} The row's id, null while it waits
   */
  async record(report, { later = false } = {}) {
    const { jobId, snapshot } = report;

    if (!snapshot) {
      return state.direct.usage(report);
    }

    const key = `${jobId} ${snapshot.attempt}`;

    if (later && collects(state)) {
      state.usage.set(key, { ...report, at: state.now() });
      added(state);

      return null;
    }

    // An older reading must not be saved after this one.
    state.usage.delete(key);
    state.waiting?.usage.delete(key);
    await state.running;

    return state.direct.usage(report);
  },
});

/**
 * @param {RecordBatchState} state - What waits
 * @returns {RecordBatch['samples']} Where this node's samples go
 */
const sampleRecorder = state => ({
  /**
   * @param {any} sample - A reading
   * @returns {Promise<string | null>} The row's id, null while it waits
   */
  async record(sample) {
    if (!collects(state)) {
      return state.direct.samples(sample);
    }

    state.samples.push({ ...sample, at: state.now() });

    if (state.samples.length > RECORD_BUFFER_MAX) {
      state.samples.shift();
    }
    added(state);

    return null;
  },
});

/**
 * Collects a node's resource samples and live usage and sends them together,
 * numbered, so that a batch whose answer was lost is saved once. What waits is
 * in memory only. Until it is started, and while the receiver takes no
 * batches, every record is sent at once.
 *
 * @param {RecordBatchOptions} options - How to send a batch and one record,
 * whether the receiver takes batches, the node's clock and how many records a
 * batch holds at most
 * @returns {RecordBatch} The recorders, and what starts, flushes and stops them
 */
export const createRecordBatch = ({
  send,
  direct,
  supported = () => true,
  now = Date.now,
  limit = MAX_RECORDS,
}) => {
  /** @type {RecordBatchState} */
  const state = {
    send,
    direct,
    supported,
    now,
    limit,
    id: randomUUID(),
    usage: new Map(),
    samples: [],
    waiting: null,
    seq: 0,
    timer: undefined,
    log: undefined,
    running: Promise.resolve(),
    queued: null,
  };

  return {
    usage: usageRecorder(state),
    samples: sampleRecorder(state),
    /** @returns {Promise<void>} */
    flush: () => flush(state),

    /** @param {RecordBatchState['log']} [log] - Where failures are said */
    start(log) {
      state.log = log;
      state.timer ??= every(
        RECORD_BATCH_MS,
        () => flush(state),
        error => log?.warn({ err: error }, 'could not send usage and samples')
      );
    },

    /** Sends what waits, and every later record at once.
     * @returns {Promise<void>} */
    async stop() {
      const { timer } = state;
      state.timer = undefined;
      await stopTimers([timer]);
      await flush(state);
    },
  };
};
