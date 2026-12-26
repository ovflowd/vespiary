import { pino } from 'pino';

import { MINUTE_MS } from './constants.mjs';

/** @import { DestinationStream } from 'pino' */

/** pino's numeric levels the sink keeps: error and fatal. */
const PINO_LEVELS = /** @type {Record<number, 'error' | 'fatal'>} */ ({
  50: 'error',
  60: 'fatal',
});

/** How long a repeat of the same message and error code is dropped. */
export const LOG_SINK_DEDUPE_MS = 10 * MINUTE_MS;

/** The most entries one hour keeps. */
export const LOG_SINK_HOURLY = 60;

/** How often the entries waiting are written. */
const LOG_SINK_FLUSH_MS = 5000;

/** The most entries waiting for a write; more are dropped. */
const MAX_PENDING = 100;

/** @typedef {{ level: 'error' | 'fatal', msg: string, component: string | null, code: string | null, error: string | null }} SinkEntry */
/** @typedef {(entry: SinkEntry) => Promise<unknown>} SinkWriter */

/**
 * What of a pino line the log keeps: the message, the logger's component and
 * the error's code and message, never its stack.
 *
 * @param {Record<string, any>} line - The parsed line
 * @param {'error' | 'fatal'} level - Its level
 * @returns {SinkEntry} The entry
 */
const entryOf = (line, level) => ({
  level,
  msg: String(line.msg ?? ''),
  component: typeof line.component === 'string' ? line.component : null,
  code: typeof line.err?.code === 'string' ? line.err.code : null,
  error: typeof line.err?.message === 'string' ? line.err.message : null,
});

/**
 * The check of whether an entry is new enough and the hour has room for it.
 *
 * @param {() => number} now - The clock
 * @returns {(entry: SinkEntry) => boolean} True to keep an entry
 */
const createAdmission = now => {
  /** @type {Map<string, number>} */
  const seen = new Map();
  let hourStart = 0;
  let hourCount = 0;

  return entry => {
    const at = now();
    const key = `${entry.msg}\u0000${entry.code ?? ''}`;
    const last = seen.get(key);

    if (last !== undefined && at - last < LOG_SINK_DEDUPE_MS) {
      return false;
    }

    if (at - hourStart >= 60 * MINUTE_MS) {
      hourStart = at;
      hourCount = 0;

      for (const [old, when] of seen) {
        if (at - when >= LOG_SINK_DEDUPE_MS) {
          seen.delete(old);
        }
      }
    }

    if (hourCount >= LOG_SINK_HOURLY) {
      return false;
    }

    seen.set(key, at);
    hourCount += 1;

    return true;
  };
};

/**
 * A pino destination that keeps the daemon's errors for the log: the same
 * message and error code once per `LOG_SINK_DEDUPE_MS`, at most
 * `LOG_SINK_HOURLY` an hour. Until `attach` names where they go, and while
 * that fails, entries are dropped without a word: logging that failure would
 * feed the sink again.
 *
 * @param {{ now?: () => number }} [options] - The clock, for tests
 * @returns {{ write(chunk: string): void; attach(write: SinkWriter, timing?: { intervalMs?: number; }): () => Promise<void>; flush: () => Promise<void>; }} The sink: `write` for pino, `attach` to start writing, `flush`
 */
export const createLogSink = (options = {}) => {
  const admit = createAdmission(options.now ?? Date.now);
  /** @type {SinkEntry[]} */
  const pending = [];
  /** @type {SinkWriter | null} */
  let writer = null;

  /**
   * Writes the entries waiting, dropping those that fail.
   *
   * @returns {Promise<void>}
   */
  const flush = async () => {
    const batch = pending.splice(0);

    for (const entry of batch) {
      try {
        await writer?.(entry);
      } catch {
        // Logging this would write to the sink again.
      }
    }
  };

  return {
    /**
     * Takes one line from pino.
     *
     * @param {string} chunk - A JSON line
     * @returns {void}
     */
    write(chunk) {
      /** @type {Record<string, any>} */
      let line;

      try {
        line = JSON.parse(chunk);
      } catch {
        return;
      }

      const level = PINO_LEVELS[line.level];

      if (!level || !writer || pending.length >= MAX_PENDING) {
        return;
      }

      const entry = entryOf(line, level);

      if (admit(entry)) {
        pending.push(entry);
      }
    },

    /**
     * Starts writing entries, every `LOG_SINK_FLUSH_MS`.
     *
     * @param {SinkWriter} write - Records one entry
     * @param {{ intervalMs?: number }} [timing] - The flush interval
     * @returns {() => Promise<void>} Stops, after writing what waits
     */
    attach(write, timing = {}) {
      writer = write;

      const timer = setInterval(
        () => void flush(),
        timing.intervalMs ?? LOG_SINK_FLUSH_MS
      );

      timer.unref();

      return async () => {
        clearInterval(timer);
        await flush();
        writer = null;
      };
    },

    flush,
  };
};

/** @typedef {ReturnType<typeof createLogSink>} LogSink */

/**
 * The daemon's log destination: stdout at the configured level, and errors
 * to the sink as well.
 *
 * @param {string} level - The configured level
 * @param {LogSink} sink - The sink
 * @returns {DestinationStream | undefined} The destination, none when the
 * log is silent
 */
export const sinkDestination = (level, sink) =>
  level === 'silent'
    ? undefined
    : pino.multistream([
        {
          level: /** @type {pino.Level} */ (level),
          stream: pino.destination(1),
        },
        { level: 'error', stream: sink },
      ]);
