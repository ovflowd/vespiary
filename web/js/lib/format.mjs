import {
  AGO_LIMITS,
  DAY_S,
  DEFAULT_TRUNCATE,
  HOUR_S,
  MINUTE_S,
  PLATFORMS,
  PROVIDERS,
  SECOND_MS,
  STOPPED_STATES,
} from './constants.mjs';

const numberFormat = new Intl.NumberFormat();
const compactFormat = new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
});
const currencyFormat = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 2,
});
const smallCurrencyFormat = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 4,
});
const relativeFormat = new Intl.RelativeTimeFormat(undefined, {
  numeric: 'auto',
});
const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'long',
});
const dayFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeZone: 'UTC',
});
const shortDayFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});
const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
});

/** Shown where a value is unknown. */
export const DASH = '—';

/** Units of `bytes`, in steps of 1024. */
const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];

/**
 * Whether a value is missing.
 *
 * @param {number | null | undefined} value - Any optional number
 * @returns {value is null | undefined} True for null and undefined
 */
const missing = value => value === null || value === undefined;

/**
 * A number with grouping for the user's locale.
 *
 * @param {number | null | undefined} value - The number
 * @returns {string} e.g. `12,345`, or a dash when unknown
 */
export const num = value =>
  missing(value) ? DASH : numberFormat.format(value);

/**
 * A large number, abbreviated.
 *
 * @param {number | null | undefined} value - The number
 * @returns {string} e.g. `1.2M`, or a dash when unknown
 */
export const compact = value =>
  missing(value) ? DASH : compactFormat.format(value);

/**
 * An amount in US dollars; amounts under a dollar keep four decimals.
 *
 * @param {number | null | undefined} value - Dollars
 * @returns {string} e.g. `$0.0042`, or a dash when unknown
 */
export const usd = value => {
  if (missing(value)) {
    return DASH;
  }

  return value !== 0 && Math.abs(value) < 1
    ? smallCurrencyFormat.format(value)
    : currencyFormat.format(value);
};

/**
 * A percentage, with one decimal below 10.
 *
 * @param {number | null | undefined} value - 0..100
 * @returns {string} e.g. `7.5%`, or a dash when unknown
 */
export const pct = value =>
  missing(value) || Number.isNaN(value)
    ? DASH
    : `${value.toFixed(value < 10 ? 1 : 0)}%`;

/**
 * What share of a whole a part is.
 *
 * @param {number} part - The part
 * @param {number} whole - The whole
 * @returns {number} The share in percent (0..100), 0 when the whole is empty
 */
export const percentOf = (part, whole) =>
  whole > 0 ? Math.min(100, Math.max(0, (part / whole) * 100)) : 0;

/**
 * A byte count in binary units.
 *
 * @param {number | null | undefined} count - Bytes
 * @returns {string} e.g. `1.5 GiB`, or a dash when unknown
 */
export const bytes = count => {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
    return DASH;
  }

  let value = count;
  let unit = 0;
  while (Math.abs(value) >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }

  return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${BYTE_UNITS[unit]}`;
};

/**
 * A duration in the two largest units that matter.
 *
 * @param {number | null | undefined} ms - Milliseconds
 * @returns {string} e.g. `3m 12s` or `2d 4h`, or a dash when unknown
 */
export const duration = ms => {
  if (missing(ms) || ms < 0) {
    return DASH;
  }

  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ${seconds % 60}s`;
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    return `${hours}h ${minutes % 60}m`;
  }

  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
};

/**
 * @param {string} span - e.g. `9 min`
 * @param {boolean} past - Whether it lies behind
 * @returns {string} e.g. `9 min ago` or `in 9 min` */
const briefly = (span, past) => (past ? `${span} ago` : `in ${span}`);

/**
 * How long ago (or from now) a moment is, in words.
 *
 * @param {number | null | undefined} at - Milliseconds since the epoch
 * @param {boolean} [brief] - Abbreviate elapsed units
 * @returns {string} e.g. `3 minutes ago`, or a dash when unknown
 */
export const ago = (at, brief = false) => {
  if (at === null || at === undefined || Number.isNaN(at)) {
    return DASH;
  }

  const seconds = Math.round((at - Date.now()) / SECOND_MS);
  const abs = Math.abs(seconds);

  /** @param {number} scale - Seconds per unit
   * @param {Intl.RelativeTimeFormatUnit} unit - Relative time unit
   * @param {string} short - Abbreviation
   * @returns {string} Relative time
   */
  const format = (scale, unit, short) =>
    brief && seconds
      ? briefly(`${Math.round(abs / scale)} ${short}`, seconds < 0)
      : relativeFormat.format(Math.round(seconds / scale), unit);
  if (abs < AGO_LIMITS.seconds) {
    return format(1, 'second', 's');
  }
  if (abs < AGO_LIMITS.minutes) {
    return format(MINUTE_S, 'minute', 'min');
  }
  if (abs < AGO_LIMITS.hours) {
    return format(HOUR_S, 'hour', 'h');
  }
  return format(DAY_S, 'day', 'd');
};

/** @param {number} at - Event timestamp in milliseconds
 * @returns {string} Relative time using a single whole unit */
export function shortAgo(at) {
  const now = Date.now();
  const seconds = Math.floor(Math.abs(now - at) / SECOND_MS);
  if (seconds === 0) {
    return 'now';
  }

  const past = at <= now;
  if (seconds >= DAY_S) {
    return briefly(`${Math.floor(seconds / DAY_S)}d`, past);
  }
  if (seconds >= HOUR_S) {
    return briefly(`${Math.floor(seconds / HOUR_S)}h`, past);
  }
  if (seconds >= MINUTE_S) {
    return briefly(`${Math.floor(seconds / MINUTE_S)}m`, past);
  }
  return briefly(`${seconds}s`, past);
}

/**
 * A moment as date and time.
 *
 * @param {number | null | undefined} at - Milliseconds since the epoch
 * @returns {string} e.g. `Dec 14, 2026, 3:04 PM`, or a dash when unknown
 */
export const dateTime = at =>
  at === null || at === undefined || Number.isNaN(at)
    ? DASH
    : dateTimeFormat.format(at);

/**
 * A date without a time, such as a changelog's, the same in every time zone.
 *
 * @param {string} date - A day as `2026-12-20`
 * @returns {string} e.g. `Dec 20, 2026`
 */
export const calendarDate = date => dayFormat.format(Date.parse(date));

/**
 * A day of a daily chart, the same in every time zone.
 *
 * @param {number} at - Milliseconds since the epoch
 * @returns {string} e.g. `Dec 20`
 */
export const shortDay = at => shortDayFormat.format(at);

/**
 * A moment as time of day.
 *
 * @param {number | null | undefined} at - Milliseconds since the epoch
 * @returns {string} e.g. `15:04`, or a dash when unknown
 */
export const clock = at => (at ? timeFormat.format(at) : DASH);

/**
 * A count with its noun.
 *
 * @param {number} count - How many
 * @param {string} singular - Noun for one
 * @param {string} [many] - Noun for any other count, `<singular>s` by default
 * @returns {string} e.g. `3 jobs`
 */
export const plural = (count, singular, many = `${singular}s`) =>
  `${numberFormat.format(count)} ${count === 1 ? singular : many}`;

/**
 * Cuts text to `max` characters, the last one an ellipsis.
 *
 * @param {string} text - Any text
 * @param {number} [max] - Longest result
 * @returns {string} The text, clipped when longer
 */
export const truncate = (text, max = DEFAULT_TRUNCATE) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/**
 * Uncached input plus generated tokens. Cache activity is shown separately.
 *
 * @param {{inputTokens?: number, outputTokens?: number, reasoningTokens?: number} | null | undefined} totals - A
 * usage row
 * @returns {number} Input, output and reasoning tokens together
 */
export const totalTokens = totals =>
  totals
    ? (totals.inputTokens ?? 0) +
      (totals.outputTokens ?? 0) +
      (totals.reasoningTokens ?? 0)
    : 0;

/**
 * Where a job stands in its attempts. `attempts` counts the failed ones, so a
 * running, queued or finished job is on the attempt after them, and a stopped
 * one (failed, cancelled, parked) has used them.
 *
 * @param {{ state: string, attempts: number, maxAttempts: number }} job - The
 * job
 * @returns {string | null} e.g. `attempt 2 of 3` or `3 of 3 attempts failed`,
 * or null before any attempt failed
 */
export const attemptLabel = ({ state, attempts, maxAttempts }) => {
  if (attempts <= 0) {
    return null;
  }

  return STOPPED_STATES.includes(state)
    ? `${attempts} of ${maxAttempts} attempts failed`
    : `attempt ${attempts + 1} of ${maxAttempts}`;
};

/**
 * The value of a numeric form field: `blank` when it is empty, otherwise the
 * number as typed. A typed 0 stays 0 and an out-of-range value is sent
 * unchanged, so the server's validation reports it instead of the form
 * replacing it.
 *
 * @param {string} text - What the field holds
 * @param {number} blank - The value of an empty field
 * @returns {number} The number to send
 */
export const numberInput = (text, blank) => {
  const trimmed = text.trim();

  return trimmed === '' ? blank : Number(trimmed);
};

/**
 * Who is signed in, for display: a passkey session's actor is
 * `passkey:<label>`, and the label is what people chose.
 *
 * @param {string | null | undefined} actor - The actor of a session or token
 * @returns {string} The passkey label, the actor as is, or nothing
 */
export const actorLabel = actor =>
  actor ? actor.replace(/^passkey:/, '') : '';

/**
 * The display name of an agent provider.
 *
 * @param {string} id - Provider id, e.g. `claude`
 * @returns {string} e.g. `Claude Code`, or the id when unknown
 */
export const providerLabel = id =>
  PROVIDERS.find(provider => provider.id === id)?.label ?? id;

/**
 * The display name of a chat platform.
 *
 * @param {string} id - Platform id, e.g. `slack`
 * @returns {string} e.g. `Slack`, or the id when unknown
 */
export const platformLabel = id =>
  id === 'web'
    ? 'Dashboard chat'
    : (PLATFORMS.find(platform => platform.id === id)?.label ?? id);

/** Express elapsed time in at most two units.
 * @param {number} ms - Session duration
 * @returns {string} Compact duration
 */
export const spacedDuration = ms =>
  duration(ms)
    .replaceAll(
      /(\d)([dhms])/gu,
      (_, n, unit) => `${n} ${unit === 'm' ? 'min' : unit}`
    )
    .replace(/ 0 (min|s|h)$/u, '');

/**
 * Capitalizes the first letter of a display label while preserving acronyms.
 * @param {string} label - Display label
 * @returns {string} The sentence-case label
 */
export const sentenceCase = label =>
  label.charAt(0).toUpperCase() + label.slice(1);

/**
 * Formats a review verdict for display.
 * @param {string} verdict - Stored review verdict
 * @returns {string} The display label
 */
export const reviewVerdictLabel = verdict =>
  sentenceCase(verdict.toLowerCase());

/**
 * A server sentence as people read it: a capital first and a full stop.
 *
 * @param {string} text - The sentence
 * @returns {string} The sentence, tidied
 */
export const sentence = text => {
  const trimmed = text.trim();

  if (!trimmed) {
    return trimmed;
  }

  const capital = `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;

  return /[.!?…]$/.test(capital) ? capital : `${capital}.`;
};
