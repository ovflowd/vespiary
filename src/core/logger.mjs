import { pino } from 'pino';

import { MAX_REDACT_DEPTH, REDACT_PATHS } from './constants.mjs';
import { scrubRecord } from './scrub.mjs';
import { cutText } from './text.mjs';
import { redactUrl } from './url.mjs';

/** @import { Logger } from 'pino' */
/** @import { LoggerOptions } from './types.d.ts' */

const SENSITIVE_KEY =
  /(token|secret|password|passwd|api[-_]?key|authorization|cookie|private[-_]?key|credential|master[-_]?key|setup[-_]?code)/i;

/** The longest string a line keeps: masking a longer one can take seconds. */
const MAX_LOG_STRING = 8 * 1024;

/**
 * Masks a finished line: its message, errors and bindings can all quote a
 * credential that no key name gives away.
 *
 * @param {string} line - A JSON line from pino
 * @returns {string} The line without credentials
 */
const scrubLine = line => {
  const record = JSON.parse(line, (_key, value) =>
    typeof value === 'string' ? cutText(value, MAX_LOG_STRING) : value
  );

  return `${JSON.stringify(scrubRecord(record))}\n`;
};

/**
 * Creates the daemon's structured logger, with credentials redacted.
 *
 * @param {LoggerOptions} [options] - Level, destination and base bindings
 * @returns {Logger} The logger
 */
export const createLogger = (options = {}) => {
  const config = {
    level: options.level ?? 'info',
    base: options.base ?? null,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    hooks: { streamWrite: scrubLine },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  return options.destination ? pino(config, options.destination) : pino(config);
};

/**
 * Deep copy with every value under a sensitive-looking key replaced, for
 * audit rows and event payloads.
 *
 * @param {unknown} value - The value to copy
 * @param {number} [depth] - How deep the recursion already is
 * @returns {unknown} The redacted copy
 */
export const redactDeep = (value, depth = 0) => {
  if (typeof value === 'string' && value.includes('://')) {
    return redactUrl(value);
  }
  if (depth > MAX_REDACT_DEPTH || value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(item => redactDeep(item, depth + 1));
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SENSITIVE_KEY.test(key) && item !== null && item !== false
        ? '[redacted]'
        : redactDeep(item, depth + 1),
    ])
  );
};
