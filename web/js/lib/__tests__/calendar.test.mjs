import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
  addDays,
  addMonths,
  browserLocale,
  calendarWords,
  clampDate,
  firstDayOfWeek,
  isDate,
  localDate,
  monthWeeks,
  tomorrow,
  weekday,
} from '../calendar.mjs';

describe('days', () => {
  it('takes only days that exist, written as a date input writes them', () => {
    assert.ok(isDate('2028-02-29'));
    assert.ok(isDate('0002-03-04'));
    for (const text of ['2027-02-29', '2027-13-01', '2027-1-1', '', null]) {
      assert.equal(isDate(text), false, String(text));
    }
  });

  it('counts days and months across their ends', () => {
    assert.equal(addDays('2027-12-31', 1), '2028-01-01');
    assert.equal(addDays('2027-03-01', -1), '2027-02-28');
    assert.equal(addMonths('2027-01-31', 1), '2027-02-28');
    assert.equal(addMonths('2028-02-29', 12), '2029-02-28');
    assert.equal(addMonths('2027-01-15', -1), '2026-12-15');
    assert.equal(addMonths('0099-12-31', 1), '0100-01-31');
  });

  it('stays within the years a date input takes', () => {
    assert.equal(addDays('9999-12-31', 1), '9999-12-31');
    assert.equal(addMonths('0001-01-01', -1), '0001-01-01');
  });

  it('reads the clock where the browser runs', () => {
    const lateNight = new Date(2027, 0, 31, 23, 30);
    assert.equal(localDate(lateNight), '2027-01-31');
    assert.equal(tomorrow(lateNight), '2027-02-01');
  });

  it('keeps a day within its range, ignoring a bound that is no day', () => {
    assert.equal(clampDate('2027-01-01', '2027-01-02'), '2027-01-02');
    assert.equal(
      clampDate('2027-06-01', undefined, '2027-03-01'),
      '2027-03-01'
    );
    assert.equal(clampDate('2027-01-01', '', 'soon'), '2027-01-01');
  });
});

describe('a month', () => {
  it('starts its weeks on the day asked for', () => {
    // 1 January 2027 was a Friday.
    assert.equal(weekday('2027-01-01', 1), 4);
    assert.equal(weekday('2027-01-01', 7), 5);
    assert.equal(weekday('2027-01-01', 6), 6);
    assert.equal(monthWeeks('2027-01-15', 1)[0]?.indexOf('2027-01-01'), 4);
    assert.equal(monthWeeks('2027-01-15', 7)[0]?.indexOf('2027-01-01'), 5);
  });

  it('is six weeks long and holds each of its days once', () => {
    for (const month of ['2027-02-01', '2027-05-01', '2028-02-01']) {
      const weeks = monthWeeks(month, 1);
      assert.equal(weeks.length, 6);
      assert.ok(weeks.every(week => week.length === 7));
      const days = weeks.flat().filter(Boolean);
      assert.equal(days[0], month);
      assert.equal(addDays(days.at(-1) ?? '', 1), addMonths(month, 1));
      assert.equal(new Set(days).size, days.length);
    }
  });
});

/** @param {string} language - What the browser says it speaks */
const speaks = language => {
  Object.defineProperty(globalThis, 'navigator', {
    value: { language },
    configurable: true,
  });
};

describe('a locale', () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', /** @type {any} */ (real));
  });

  it("is the browser's, or English where that names none", () => {
    speaks('de-DE');
    assert.equal(browserLocale(), 'de-DE');
    speaks('en-US@posix');
    assert.equal(browserLocale(), 'en');
  });

  it("says which day the week starts on, and the days' names in order", () => {
    assert.equal(firstDayOfWeek('en-US'), 7);
    assert.equal(firstDayOfWeek('de-DE'), 1);

    const german = calendarWords('de-DE', 1);
    assert.equal(german.month('2027-03-05'), 'März 2027');
    assert.equal(german.number('2027-03-05'), '5');
    assert.deepEqual(german.weekdays.map(day => day.long).slice(0, 2), [
      'Montag',
      'Dienstag',
    ]);
    assert.equal(calendarWords('en-US', 7).weekdays[0]?.long, 'Sunday');
  });

  it('heads a column with a name that fits it', () => {
    assert.equal(calendarWords('en-US', 7).weekdays[0]?.short, 'Sun');
    // Its short name is the whole word, "domingo".
    assert.equal(calendarWords('pt-PT', 7).weekdays[0]?.short, 'D');
  });

  it('names Gregorian dates, as a date input holds them', () => {
    const words = calendarWords('th-TH', 7);
    assert.match(words.full('2027-03-05'), /2027/);
  });
});
