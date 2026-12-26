import { api } from '../lib/api.mjs';
import { DAY_S, HOUR_S, MINUTE_S, SECOND_MS } from '../lib/constants.mjs';
import { ago, dateTime, pct } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { useTick } from '../lib/use-poll.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { Tooltip } from './tooltip.mjs';
import { METER_HIGH, Meter } from './ui/meter.mjs';
import { Time } from './ui/time.mjs';

/** @import { Markup, UsageWindow } from '../types.d.ts' */

/** How each window kind reads, in the order they are shown. */
const WINDOW_LABELS = Object.freeze(
  /** @type {Record<string, string>} */ ({
    session: 'Session',
    weekly: 'Weekly',
    weekly_opus: 'Weekly (Opus)',
    weekly_sonnet: 'Weekly (Sonnet)',
  })
);

const ORDER = Object.keys(WINDOW_LABELS);

/**
 * The windows in display order: the known kinds first, the rest by name.
 *
 * @param {UsageWindow[]} windows - The windows
 * @returns {UsageWindow[]} The same windows, sorted
 */
const sorted = windows =>
  windows.toSorted((a, b) => {
    const left = ORDER.indexOf(a.kind);
    const right = ORDER.indexOf(b.kind);

    return (
      (left === -1 ? ORDER.length : left) -
        (right === -1 ? ORDER.length : right) || a.kind.localeCompare(b.kind)
    );
  });

/**
 * What a window's meter says beside its label.
 *
 * @param {UsageWindow} window - The window
 * @param {number} now - The current time
 * @returns {string} e.g. `42% · resets in 3 hours`
 */
const detailOf = (window, now) => {
  if (window.resetsAt !== null && window.resetsAt <= now) {
    return `reset ${ago(window.resetsAt)}`;
  }

  const used = window.usedPercent === null ? '?' : pct(window.usedPercent);

  return window.resetsAt === null
    ? used
    : `${used} · resets ${ago(window.resetsAt)}`;
};

/** @type {[number, string][]} */
const RESET_UNITS = [
  [DAY_S, 'd'],
  [HOUR_S, 'h'],
  [MINUTE_S, 'm'],
];

/**
 * Keep model-specific limits distinct even when their durations match.
 * @param {UsageWindow} window - Provider reading
 * @returns {string} Duration or kind when the duration is unknown
 */
const windowLabel = ({ kind, windowMinutes: minutes }) => {
  const name = WINDOW_LABELS[kind] ?? kind;
  if (!minutes || minutes < 0) {
    return name;
  }
  const day = DAY_S / MINUTE_S;
  const hour = HOUR_S / MINUTE_S;
  let duration = `${minutes}m`;
  if (minutes % day === 0) {
    duration = `${minutes / day}d`;
  } else if (minutes % hour === 0) {
    duration = `${minutes / hour}h`;
  }
  return kind === 'session' || kind === 'weekly'
    ? duration
    : `${duration} ${name.replace('Weekly ', '')}`;
};

/**
 * The reset distance in one unit so the table can keep it on one line.
 *
 * @param {number} delta - Milliseconds until reset
 * @returns {string} A short relative time
 */
const resetTime = delta => {
  const seconds = Math.abs(delta) / SECOND_MS;
  const [unit, suffix] = RESET_UNITS.find(([size]) => seconds >= size) ?? [
    1,
    's',
  ];
  const distance = `${Math.round(seconds / unit)} ${suffix}`;
  return delta > 0 ? `resets in ${distance}` : `reset ${distance} ago`;
};

/**
 * A table meter with reporting and reset timestamps on the bar.
 *
 * @param {{ window: UsageWindow, now: number }} props - The reading and clock
 * @returns {Markup} One window
 */
const CompactWindow = ({ window, now }) => {
  const { observedAt, resetsAt, usedPercent } = window;
  const label = windowLabel(window);
  const value = resetsAt !== null && resetsAt <= now ? 0 : usedPercent;
  const reset = resetsAt === null ? '' : ` · Reset ${dateTime(resetsAt)}`;
  return html`<div
    class=${`meter usage-line${value !== null && value / 100 > METER_HIGH ? ' high' : ''}`}
  >
    <span>${label}</span>
    <${Tooltip} content=${`As of ${ago(observedAt)}${reset}`}>
      <progress
        tabindex="0"
        max="100"
        value=${value ?? undefined}
        aria-valuetext=${value === null ? 'unknown' : undefined}
        aria-label=${label}
      ></progress>
    <//>
    <span class="num">${value === null ? '?' : pct(value)}</span>
    ${resetsAt === null ? null : html`<span class="muted">${resetTime(resetsAt - now)}</span>`}
  </div>`;
};

/**
 * An account's usage windows as meters that turn red near the limit, with
 * when they were last reported. A window whose reset has passed shows empty.
 *
 * @param {{ windows: UsageWindow[] | undefined, empty?: string, compact?: boolean }} props - The
 * windows, and what to say when there are none
 * @returns {Markup} The meters
 */
export const UsageWindows = ({ windows, compact, empty = 'None reported' }) => {
  useTick(SECOND_MS);
  const list = sorted(windows ?? []);
  if (list.length === 0) {
    return html`<span class="muted small">${empty}</span>`;
  }

  const now = Date.now();
  if (compact) {
    return html`<div class="usage-lines small">
      ${list.map(window => html`<${CompactWindow} window=${window} now=${now} />`)}
    </div>`;
  }

  const newest = Math.max(...list.map(window => window.observedAt));

  return html`<div class="usage-windows">
    ${list.map(
      window =>
        html`<${Meter}
          label=${windowLabel(window)}
          value=${window.resetsAt !== null && window.resetsAt <= now ? 0 : window.usedPercent}
          detail=${detailOf(window, now)}
        />`
    )}
    <span class="muted small">As of <${Time} at=${newest} /></span>
  </div>`;
};

/**
 * The usage windows of every account, by account id, from GET /usage/limits.
 *
 * @returns {Map<string, UsageWindow[]>} The windows; empty until loaded or
 * when the daemon could not say
 */
export const useWindowsByAccount = () => {
  const limits = useResource(
    signal => api.get('/usage/limits', { signal }),
    [],
    { intervalMs: 15_000 }
  );
  /** @type {any[]} */
  const records = limits.data?.limits ?? [];

  return new Map(records.map(record => [record.accountId, record.windows]));
};
