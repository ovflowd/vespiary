import { api } from '../lib/api.mjs';
import { ago, pct } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { Meter, Time } from './ui.mjs';

/** @import { Markup, UsageWindow } from '../types.d.ts' */

/** How each window kind reads, in the order they are shown. */
const WINDOW_LABELS = Object.freeze(
  /** @type {Record<string, string>} */ ({
    session: '5-hour',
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

/**
 * An account's usage windows as meters that turn red near the limit, with
 * when they were last reported. A window whose reset has passed shows empty.
 *
 * @param {{ windows: UsageWindow[] | undefined, empty?: string }} props - The
 * windows, and what to say when there are none
 * @returns {Markup} The meters
 */
export const UsageWindows = ({ windows, empty = 'None reported' }) => {
  const list = sorted(windows ?? []);
  if (list.length === 0) {
    return html`<span class="muted small">${empty}</span>`;
  }

  const now = Date.now();
  const newest = Math.max(...list.map(window => window.observedAt));

  return html`<div class="usage-windows">
    ${list.map(
      window =>
        html`<${Meter}
          label=${WINDOW_LABELS[window.kind] ?? window.kind}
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
    []
  );
  /** @type {any[]} */
  const records = limits.data?.limits ?? [];

  return new Map(records.map(record => [record.accountId, record.windows]));
};
