/**
 * Usage limits as the provider CLIs report them, in a pane or in a failed
 * run's output: whether a failure is a short rate limit or a usage limit that
 * lasts until a reset, and when that reset is.
 */

import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';
import { cutText } from '#core/text.mjs';
import { USAGE_WINDOW_MAX_MINUTES } from '#services/constants.mjs';

/** @import { UsageLimit } from './types.d.ts' */

export const MODEL_REJECTION =
  /^[ \t]*(?:error:[ \t]*)?(?:unknown[ _-]model|model[ _-]not[ _-]found|invalid[ _-]model|model[ \t]+\S+[ \t]+(?:does not exist|is not supported|(?:was )?not found))\b/im;

/**
 * Failures that pass within minutes: an HTTP 429, an overloaded API.
 */
export const SHORT_RATE_LIMIT_PATTERN =
  /rate.?limit|too many requests|\b429\b|overloaded/i;

/**
 * Failures that last until the account's quota resets: Claude's weekly and
 * 5-hour limits, Codex's usage limit, an exhausted quota, xAI's credits.
 */
const USAGE_LIMIT_PATTERN =
  /usage limit|(?:weekly|5-hour|session|opus|daily|monthly) limit|hit your (?:\w+ )?limit|limit reached|quota exceeded|exceeded your (?:current )?quota|insufficient_quota|used all available credits|spending limit/i;

/** How long a usage limit is assumed to last when its notice gives no reset. */
export const USAGE_LIMIT_FALLBACK_MS = HOUR_MS;

/** A provider can still refuse a run this long after the reset it announced. */
const LATE_RESET_MS = 30 * MINUTE_MS;

const MONTHS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
];

/**
 * "resets Dec 19, 12am (UTC)", "resets 3pm (Europe/Berlin)", "try again at Dec
 * 24th, 2026 9:15 AM", "try again at 15:05": an optional month and day, maybe
 * with a year, a time, an optional time zone.
 */
const RESET_AT =
  /\b(?:resets?|try again)(?:\s+(?:at|on))?\s+(?:(?<month>jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(?<day>\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(?<year>\d{4}))?,?\s+(?:at\s+)?)?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<meridiem>am|pm)?(?:\s*\((?<zone>[\w/+:-]+)\))?/i;

/** "try again in 2 days 3 hours 5 minutes", Codex's relative reset. */
const RESET_IN =
  /\btry again in\s+(?:(?<days>\d+)\s*d(?:ays?)?\s*)?(?:(?<hours>\d+)\s*h(?:ours?|rs?)?\s*)?(?:(?<minutes>\d+)\s*m(?:in(?:ute)?s?)?)?/i;

/** "Claude AI usage limit reached|1766102400": the epoch seconds of the reset. */
const RESET_EPOCH = /limit reached\|(?<epoch>\d{10,13})\b/i;

/**
 * Whether a time zone name is one this runtime knows.
 *
 * @param {string} zone - An IANA name or UTC
 * @returns {boolean} True when it can be used
 */
const knownZone = zone => {
  try {
    const format = new Intl.DateTimeFormat('en-US', { timeZone: zone });

    return format.resolvedOptions().timeZone.length > 0;
  } catch {
    return false;
  }
};

/**
 * The wall clock of a time zone at an instant.
 *
 * @param {number} epoch - The instant
 * @param {string} zone - The time zone
 * @returns {{ year: number, month: number, day: number, hour: number, minute: number }}
 * Its fields, month from 0
 */
const wallClock = (epoch, zone) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(epoch);
  /** @type {Record<string, number>} */
  const fields = {};
  for (const part of parts) {
    fields[part.type] = Number(part.value);
  }

  return {
    year: fields.year ?? 1970,
    month: (fields.month ?? 1) - 1,
    day: fields.day ?? 1,
    hour: fields.hour ?? 0,
    minute: fields.minute ?? 0,
  };
};

/**
 * The instant a wall-clock time in a time zone names. Two passes settle the
 * offset across a daylight saving change.
 *
 * @param {{ year: number, month: number, day: number, hour: number, minute: number }}
 * wall - The wall-clock time, month from 0
 * @param {string} zone - The time zone
 * @returns {number} The instant
 */
const zonedInstant = (wall, zone) => {
  const asUtc = Date.UTC(
    wall.year,
    wall.month,
    wall.day,
    wall.hour,
    wall.minute
  );
  /**
   * The zone's offset from UTC at an instant.
   *
   * @param {number} epoch - The instant
   * @returns {number} The offset in ms
   */
  const offsetAt = epoch => {
    const seen = wallClock(epoch, zone);
    const flooredEpoch = Math.floor(epoch / MINUTE_MS) * MINUTE_MS;

    return (
      Date.UTC(seen.year, seen.month, seen.day, seen.hour, seen.minute) -
      flooredEpoch
    );
  };
  const first = asUtc - offsetAt(asUtc);

  return asUtc - offsetAt(first);
};

/**
 * The hour of a clock reading on the 24-hour clock.
 *
 * @param {number} hour - The hour as written
 * @param {string | undefined} meridiem - am, pm or nothing
 * @returns {number | null} The hour, or null when out of range
 */
const hourOf = (hour, meridiem) => {
  if (!meridiem) {
    return hour <= 23 ? hour : null;
  }

  if (hour < 1 || hour > 12) {
    return null;
  }

  const base = hour % 12;

  return meridiem.toLowerCase() === 'pm' ? base + 12 : base;
};

/**
 * The reset an absolute reading names: the next such time after `now` when it
 * gives no date, or the one that just passed rather than tomorrow's, else that
 * date in the year it names (else this year, next year once it is well past).
 *
 * @param {Record<string, string | undefined>} groups - The match's groups
 * @param {{ now: number, zone: string }} at - The current time and the zone to
 * read it in when the text names none
 * @returns {number | null} The reset, or null when it cannot be read
 */
const absoluteReset = (groups, { now, zone: defaultZone }) => {
  const zone = groups.zone ?? defaultZone;
  const hour = hourOf(Number(groups.hour), groups.meridiem);
  const minute = Number(groups.minute ?? 0);
  if (hour === null || minute > 59 || !knownZone(zone)) {
    return null;
  }

  const today = wallClock(now, zone);
  if (!groups.month) {
    const [reset = null] = [-1, 0, 1]
      .map(days =>
        zonedInstant({ ...today, day: today.day + days, hour, minute }, zone)
      )
      .filter(time => time > now - LATE_RESET_MS);

    return reset;
  }

  const month = MONTHS.indexOf(groups.month.slice(0, 3).toLowerCase());
  const day = Number(groups.day);
  const year = Number(groups.year ?? today.year);
  const reset = zonedInstant({ year, month, day, hour, minute }, zone);

  return !groups.year && reset < now - DAY_MS
    ? zonedInstant({ year: year + 1, month, day, hour, minute }, zone)
    : reset;
};

/**
 * The reset a "try again in 2 days 3 hours" names.
 *
 * @param {string} text - The notice
 * @param {number} now - The current time
 * @returns {number | null} The reset, or null when it names none
 */
const relativeReset = (text, now) => {
  const groups = RESET_IN.exec(text)?.groups;
  if (!groups || !(groups.days || groups.hours || groups.minutes)) {
    return null;
  }

  return (
    now +
    Number(groups.days ?? 0) * DAY_MS +
    Number(groups.hours ?? 0) * HOUR_MS +
    Number(groups.minutes ?? 0) * MINUTE_MS
  );
};

/**
 * The reset an epoch after "limit reached|" names, in seconds or ms.
 *
 * @param {string} text - The notice
 * @returns {number | null} The reset, or null when it names none
 */
const epochReset = text => {
  const epoch = RESET_EPOCH.exec(text)?.groups?.epoch;
  if (!epoch) {
    return null;
  }

  return epoch.length > 10 ? Number(epoch) : Number(epoch) * 1000;
};

/**
 * A wait for a usage reset ends no later than the longest usage window from
 * now, whoever reports it.
 *
 * @param {number | null} resetsAt - The reset as reported
 * @param {number} now - The current time
 * @returns {number | null} The reset to wait for, or null when none is given
 */
export const boundReset = (resetsAt, now) =>
  resetsAt === null
    ? null
    : Math.min(resetsAt, now + USAGE_WINDOW_MAX_MINUTES * MINUTE_MS);

/**
 * When a usage limit resets, as its notice says: an epoch, a relative "try
 * again in", or a clock time with an optional date and zone.
 *
 * @param {string} text - The notice
 * @param {number} now - The current time
 * @param {string} [zone] - The zone a time without one is read in (default:
 * this process's)
 * @returns {number | null} The reset, or null when the notice gives none
 */
export const parseResetsAt = (
  text,
  now,
  zone = Intl.DateTimeFormat().resolvedOptions().timeZone
) => {
  const fixed = epochReset(text) ?? relativeReset(text, now);
  if (fixed !== null) {
    return fixed;
  }

  const absolute = RESET_AT.exec(text)?.groups;

  return absolute ? absoluteReset(absolute, { now, zone }) : null;
};

/**
 * Whether a failure is a usage limit, and when it resets.
 *
 * @param {string} text - The failure, or the output around it
 * @param {number} now - The current time
 * @returns {UsageLimit | null} The limit, or null when it is not one
 */
export const usageLimitOf = (text, now) => {
  const match = USAGE_LIMIT_PATTERN.exec(text);
  if (!match) {
    return null;
  }

  const start = text.lastIndexOf('\n', match.index) + 1;
  const end = text.indexOf('\n', match.index);
  const line = text.slice(start, end === -1 ? undefined : end);

  return {
    text: cutText(line.trim(), 300),
    resetsAt: boundReset(parseResetsAt(text, now), now),
  };
};

/**
 * When an account limited by `limit` may be used again.
 *
 * @param {UsageLimit} limit - The limit
 * @param {number} now - The current time
 * @returns {number} The reset, at most a usage window away, or an hour from
 * now when it gave none
 */
export const cooldownUntil = (limit, now) => {
  const until = boundReset(limit.resetsAt, now);

  return until !== null && until > now ? until : now + USAGE_LIMIT_FALLBACK_MS;
};

/**
 * A reset time for people to read, in UTC.
 *
 * @param {number | null} resetsAt - The reset
 * @returns {string} "2026-12-19 00:00 UTC", or "at an unknown time"
 */
export const describeReset = resetsAt =>
  resetsAt === null
    ? 'at an unknown time'
    : `${new Date(resetsAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
