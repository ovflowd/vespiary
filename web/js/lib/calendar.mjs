/**
 * Calendar days as `YYYY-MM-DD` text, the value of a date input, and the
 * words a locale has for them. The arithmetic runs in UTC, where no day is
 * skipped or repeated by a clock change.
 */

const FIRST = '0001-01-01';
const LAST = '9999-12-31';

/**
 * Midnight UTC of a day. Not `Date.UTC`, which reads the years below 100, as
 * a half typed year is, as ones of the last century.
 *
 * @param {number} year - The year
 * @param {number} month - The month, 0 for January; others carry over
 * @param {number} day - The day of the month; others carry over
 * @returns {Date} The moment
 */
const utc = (year, month, day) => {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  return date;
};

/**
 * @param {string} iso - A day
 * @returns {[number, number, number]} Year, month from 0 and day of the month
 */
const parts = iso => {
  const [year = 0, month = 1, day = 1] = iso.split('-').map(Number);
  return [year, month - 1, day];
};

/** @param {string} iso - A day
 * @returns {Date} Its midnight UTC */
const dateOf = iso => utc(...parts(iso));

/**
 * @param {Date} date - A moment
 * @returns {string} Its day in UTC, within the years a date input takes
 */
const textOf = date => {
  if (date.getUTCFullYear() < 1) {
    return FIRST;
  }
  return date.getUTCFullYear() > 9999 ? LAST : date.toISOString().slice(0, 10);
};

/**
 * @param {unknown} text - What a value, `min` or `max` holds
 * @returns {text is string} Whether it names a day that exists
 */
export const isDate = text =>
  typeof text === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(text) &&
  textOf(dateOf(text)) === text;

/**
 * @param {Date} [now] - A moment
 * @returns {string} The day it is where the browser runs
 */
export const localDate = (now = new Date()) =>
  textOf(utc(now.getFullYear(), now.getMonth(), now.getDate()));

/**
 * @param {string} iso - A day
 * @param {number} count - Days to add; negative to go back
 * @returns {string} The day that many later
 */
export const addDays = (iso, count) => {
  const [year, month, day] = parts(iso);
  return textOf(utc(year, month, day + count));
};

/**
 * @param {Date} [now] - A moment
 * @returns {string} The day after the one it is where the browser runs
 */
export const tomorrow = now => addDays(localDate(now), 1);

/**
 * @param {string} iso - A day
 * @param {number} count - Months to add; negative to go back
 * @returns {string} The same day of the month that many later, or the last day
 * of a shorter month
 */
export const addMonths = (iso, count) => {
  const [year, month, day] = parts(iso);
  const length = utc(year, month + count + 1, 0).getUTCDate();
  return textOf(utc(year, month + count, Math.min(day, length)));
};

/**
 * @param {string} iso - A day
 * @param {string} [min] - The first day allowed, if any
 * @param {string} [max] - The last day allowed, if any
 * @returns {string} The allowed day nearest to it
 */
export const clampDate = (iso, min, max) => {
  if (isDate(min) && iso < min) {
    return min;
  }
  return isDate(max) && iso > max ? max : iso;
};

/**
 * @param {string} iso - A day
 * @param {number} firstDay - First day of the week, 1 for Monday to 7
 * @returns {number} How far into its week the day is, 0 for the first
 */
export const weekday = (iso, firstDay) =>
  (dateOf(iso).getUTCDay() - (firstDay % 7) + 7) % 7;

/**
 * The weeks of a month. Always six, so the calendar keeps its height and its
 * buttons stay under the pointer from one month to the next.
 *
 * @param {string} iso - A day of the month
 * @param {number} firstDay - First day of the week, 1 for Monday to 7
 * @returns {(string | null)[][]} Six weeks of days, null outside the month
 */
export const monthWeeks = (iso, firstDay) => {
  const [year, month] = parts(iso);
  const first = textOf(utc(year, month, 1));
  const lead = weekday(first, firstDay);
  const length = utc(year, month + 1, 0).getUTCDate();

  return Array.from({ length: 6 }, (_week, row) =>
    Array.from({ length: 7 }, (_day, column) => {
      const index = row * 7 + column - lead;
      return index >= 0 && index < length ? addDays(first, index) : null;
    })
  );
};

/**
 * @returns {string} The browser's first language, or English where it names
 * none that `Intl` takes
 */
export const browserLocale = () => {
  try {
    return String(new Intl.Locale(navigator.language));
  } catch {
    return 'en';
  }
};

/**
 * @param {string} locale - A language tag
 * @returns {number} The first day of its week, 1 for Monday to 7; Monday where
 * the browser does not tell
 */
export const firstDayOfWeek = locale => {
  const known = /** @type {any} */ (new Intl.Locale(locale));
  const week = known.getWeekInfo?.() ?? known.weekInfo;
  return week?.firstDay ?? 1;
};

/**
 * @param {number} firstDay - First day of the week, 1 for Monday to 7
 * @returns {string[]} One week of days, in that order
 */
const week = firstDay =>
  // 1 January 2024 was a Monday.
  ['01', '02', '03', '04', '05', '06', '07'].map(day =>
    addDays(`2024-01-${day}`, firstDay - 1)
  );

/**
 * The words of a calendar in a locale. Always the Gregorian one, which is what
 * a date input holds.
 *
 * @param {string} locale - A language tag
 * @param {number} firstDay - First day of the week, 1 for Monday to 7
 * @returns {{
 * month: (iso: string) => string,
 * full: (iso: string) => string,
 * short: (iso: string) => string,
 * number: (iso: string) => string,
 * weekdays: { short: string, long: string }[]
 * }} Names of a month and a day, its number, and the week's days in order
 */
export const calendarWords = (locale, firstDay) => {
  /**
   * @param {Intl.DateTimeFormatOptions} options - What to write
   * @returns {(iso: string) => string} A writer for days
   */
  const writer = options => {
    const format = new Intl.DateTimeFormat(locale, {
      ...options,
      calendar: 'gregory',
      timeZone: 'UTC',
    });
    return iso => format.format(dateOf(iso));
  };
  const digits = new Intl.NumberFormat(locale);
  const short = writer({ weekday: 'short' });
  const long = writer({ weekday: 'long' });
  const days = week(firstDay);
  // A column of the calendar holds four letters. Where a short name is longer,
  // as Portuguese "domingo" is, the narrow ones stand in.
  const head = days.every(iso => short(iso).length <= 4)
    ? short
    : writer({ weekday: 'narrow' });

  /**
   * @param {string} iso - A day
   * @returns {{ short: string, long: string }} The names of its weekday
   */
  const names = iso => ({ short: head(iso), long: long(iso) });

  /**
   * @param {string} iso - A day
   * @returns {string} Its day of the month, in the locale's digits
   */
  const number = iso => digits.format(parts(iso)[2]);

  return {
    month: writer({ month: 'long', year: 'numeric' }),
    full: writer({
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }),
    short: writer({ day: 'numeric', month: 'short', year: 'numeric' }),
    number,
    weekdays: days.map(names),
  };
};
