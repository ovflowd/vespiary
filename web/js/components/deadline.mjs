import {
  AGO_LIMITS,
  DEADLINE_HOURS_MS,
  DEADLINE_SOON_MS,
  DEADLINE_TICK_MS,
  DEADLINE_URGENT_MS,
  HOUR_S,
} from '../lib/constants.mjs';
import { ago, dateTime } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { useTick } from '../lib/use-poll.mjs';
import { Icon } from './icons.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */

/**
 * How close a deadline is.
 *
 * @param {number} at - The deadline, in milliseconds since the epoch
 * @param {number} [now] - The current time
 * @returns {Tone} `danger` within 15 minutes, `warn` within the hour, and
 * `neutral` further away or once passed
 */
export const deadlineTone = (at, now = Date.now()) => {
  const left = at - now;
  if (left <= 0) {
    return 'neutral';
  }

  if (left < DEADLINE_URGENT_MS) {
    return 'danger';
  }

  return left < DEADLINE_SOON_MS ? 'warn' : 'neutral';
};

const hoursFormat = new Intl.RelativeTimeFormat(undefined, {
  numeric: 'always',
});

/**
 * How far off a deadline is. Where `ago` turns to days (from 18 hours), it
 * stays in hours up to two days, so one later today never reads as
 * "tomorrow".
 *
 * @param {number} at - The deadline, in milliseconds since the epoch
 * @returns {string} e.g. `in 9 minutes`, `in 23 hours`, `in 3 days`
 */
export const deadlineText = at => {
  const left = at - Date.now();
  const abs = Math.abs(left);

  return abs >= AGO_LIMITS.hours * 1000 && abs < DEADLINE_HOURS_MS
    ? hoursFormat.format(Math.round(left / (HOUR_S * 1000)), 'hour')
    : ago(at);
};

/**
 * When something runs out, as a badge that turns amber within the hour and
 * red within 15 minutes, with the exact time as its tooltip. The words carry
 * the urgency too, so it never rests on colour alone.
 *
 * @param {{ at: number, label?: string, past?: string }} props - The deadline,
 * what happens then while it is ahead (`Expires`), and once it passed
 * (`Expired`)
 * @returns {Markup} The badge
 */
export const Deadline = ({ at, label = 'Expires', past = 'Expired' }) => {
  useTick(DEADLINE_TICK_MS);
  const passed = at <= Date.now();

  return html`<${Badge}
    tone=${deadlineTone(at)}
    plain=${true}
    title=${dateTime(at)}
  >
    <${Icon} name="clock" />
    <time datetime=${new Date(at).toISOString()}
      >${passed ? past : label} ${deadlineText(at)}</time
    >
  <//>`;
};
