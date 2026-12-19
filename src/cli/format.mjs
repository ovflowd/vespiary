import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';

import { JUST_NOW_MS } from './constants.mjs';

/** @import { ColumnFormat } from './types.d.ts' */

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
const TIMESTAMP_KEY = /At$|^(at|since)$/;

/**
 * A relative time such as `5m ago` or `in 2h`.
 *
 * @param {number | null | undefined} ms - Epoch milliseconds
 * @param {number} [now] - The reference time
 * @returns {string} The relative time, or `-` without a time
 */
export const formatTime = (ms, now = Date.now()) => {
  if (ms === null || ms === undefined) {
    return '-';
  }

  const delta = now - ms;
  const abs = Math.abs(delta);

  if (abs < JUST_NOW_MS) {
    return delta >= 0 ? 'just now' : 'in a moment';
  }

  const text = relativeUnit(abs);

  return delta >= 0 ? `${text} ago` : `in ${text}`;
};

/**
 * A duration in the largest unit that keeps it readable. Rounds before
 * choosing the unit, so 59m59s reads as 1h, not 60m.
 *
 * @param {number} abs - A duration in ms
 * @returns {string} The duration in minutes, hours or days
 */
const relativeUnit = abs => {
  const minutes = Math.round(abs / MINUTE_MS);

  if (minutes < 60) {
    return `${minutes}m`;
  }

  const hours = Math.round(abs / HOUR_MS);

  return hours < 24 ? `${hours}h` : `${Math.round(abs / DAY_MS)}d`;
};

/**
 * Epoch-millisecond timestamps (`createdAt`, `since`, ...) as an ISO time
 * plus the relative one, for human YAML.
 *
 * @param {unknown} value - A value from an API answer
 * @param {string} [key] - The property the value sits under
 * @param {number} [now] - The reference time
 * @returns {unknown} The value with its timestamps made readable
 */
export const humanTimes = (value, key = '', now = Date.now()) => {
  if (Array.isArray(value)) {
    return value.map(item => humanTimes(item, '', now));
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        escapeControls(name),
        humanTimes(item, name, now),
      ])
    );
  }

  if (typeof value === 'number' && value > 0 && TIMESTAMP_KEY.test(key)) {
    return `${new Date(value).toISOString()} (${formatTime(value, now)})`;
  }

  return typeof value === 'string' ? escapeControls(value) : value;
};

/**
 * A byte count in binary units, such as `1.5 GiB`.
 *
 * @param {number | null | undefined} value - A size in bytes
 * @returns {string} The size, or `-` without one
 */
export const formatBytes = value => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return '-';
  }

  let size = value;
  let unit = 0;

  while (size >= 1024 && unit < BYTE_UNITS.length - 1) {
    size /= 1024;
    unit += 1;
  }

  return `${size.toFixed(unit === 0 ? 0 : 1)} ${BYTE_UNITS[unit]}`;
};

/**
 * A percentage with one decimal.
 *
 * @param {unknown} value - A percentage
 * @returns {string} The percentage, or `-` when it is not a number
 */
export const formatPercent = value =>
  typeof value === 'number' ? `${value.toFixed(1)}%` : '-';

/**
 * A flag that always shows its state.
 *
 * @param {unknown} value - The flag
 * @returns {string} `yes` or `no`
 */
const formatYesNo = value => (value ? 'yes' : 'no');

/**
 * A flag that only shows when it is set.
 *
 * @param {unknown} value - The flag
 * @returns {string} `yes`, or empty
 */
const formatFlag = value => (value ? 'yes' : '');

/**
 * A provider with its model, as `--provider` takes it.
 *
 * @param {{ provider: string, model?: string | null }} choice - The provider
 * and model
 * @returns {string} `provider` or `provider:model`
 */
export const formatProvider = choice =>
  choice.model ? `${choice.provider}:${choice.model}` : choice.provider;

/** Formatters a table column can name in its `format`. */
export const COLUMN_FORMATS = Object.freeze(
  /** @type {Record<ColumnFormat, (value: any) => string>} */ ({
    time: formatTime,
    bytes: formatBytes,
    percent: formatPercent,
    yesNo: formatYesNo,
    flag: formatFlag,
  })
);

/**
 * Render terminal controls visibly before adding CLI styling.
 *
 * @param {string} text - Untrusted text
 * @returns {string} Printable text
 */
export const escapeControls = text =>
  text.replaceAll(
    /\p{Cc}/gu,
    char => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`
  );

/**
 * One value as a single-line table cell.
 *
 * @param {unknown} value - The value
 * @returns {string} The cell text, `-` when empty
 */
export const formatCell = value => {
  if (value === null || value === undefined || value === '') {
    return '-';
  }

  if (Array.isArray(value)) {
    return value.length ? escapeControls(value.join(',')) : '-';
  }

  if (typeof value === 'object') {
    return escapeControls(JSON.stringify(value));
  }

  return escapeControls(String(value)).replaceAll(/\s+/g, ' ');
};

/**
 * Escape each line of a multiline document while preserving line breaks.
 *
 * @param {string} text - Document
 * @returns {string} Terminal-safe document
 */
export const escapeLines = text =>
  text.split('\n').map(escapeControls).join('\n');
