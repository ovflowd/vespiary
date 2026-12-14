import {
  AGO_HOURS,
  AGO_IN_WORDS_HOURS,
  AGO_IN_WORDS_MINUTES,
  AGO_MINUTES,
  AGO_SECONDS,
  HOURS_PER_DAY,
  MINUTE_MS,
  MINUTES_PER_HOUR,
  SECOND_MS,
  SECONDS_PER_MINUTE,
  UNIT_MS,
} from './constants.mjs';

const DURATION = /^(\d+)([mhdw])$/;
const EPOCH_MS = /^\d{10,}$/;

/**
 * Parses a `since` filter: ms since the epoch, an ISO date, or a relative
 * duration such as `24h` or `7d`.
 *
 * @param {string | undefined} value - The filter as the user typed it
 * @param {number} now - The current time, which relative durations count back
 * from
 * @returns {number | undefined} The timestamp in ms, undefined when no filter
 * was given, or NaN when the value is none of those forms
 */
export const parseSince = (value, now) => {
  if (value === undefined || value === '') {
    return undefined;
  }

  if (EPOCH_MS.test(value)) {
    return Number(value);
  }

  const duration = DURATION.exec(value);

  if (duration) {
    const unit = /** @type {keyof typeof UNIT_MS} */ (duration[2]);

    return now - Number(duration[1]) * UNIT_MS[unit];
  }

  return Date.parse(value);
};

/**
 * How long ago a time was, roughly.
 *
 * @param {number | null | undefined} at - The time in ms
 * @param {number} now - The current time in ms
 * @returns {string} `never`, or e.g. `42s ago`, `5m ago`, `3h ago`, `2d ago`
 */
export const ago = (at, now) => {
  if (at === null || at === undefined) {
    return 'never';
  }

  const seconds = Math.max(0, Math.round((now - at) / SECOND_MS));

  if (seconds < AGO_SECONDS) {
    return `${seconds}s ago`;
  }

  const minutes = Math.round(seconds / SECONDS_PER_MINUTE);

  if (minutes < AGO_MINUTES) {
    return `${minutes}m ago`;
  }

  const hours = Math.round(minutes / MINUTES_PER_HOUR);

  if (hours < AGO_HOURS) {
    return `${hours}h ago`;
  }

  return `${Math.round(hours / HOURS_PER_DAY)}d ago`;
};

/**
 * How long ago something happened, in words and the coarsest unit that
 * still says something.
 *
 * @param {number} elapsedMs - The time since
 * @returns {string} The age, e.g. `5 min ago`
 */
export const agoInWords = elapsedMs => {
  const minutes = Math.max(0, Math.round(elapsedMs / MINUTE_MS));

  if (minutes < AGO_IN_WORDS_MINUTES) {
    return `${minutes} min ago`;
  }

  const hours = Math.round(minutes / MINUTES_PER_HOUR);

  return hours < AGO_IN_WORDS_HOURS
    ? `${hours} h ago`
    : `${Math.round(hours / HOURS_PER_DAY)} d ago`;
};
