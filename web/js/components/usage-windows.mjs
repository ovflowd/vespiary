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
    monthly: 'Monthly',
    premium: 'Premium interactions',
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
 * @typedef {{supported:boolean,interval:number,error?:string}} Probe
 */
/**
 * Rate each observation independently of when the page loaded.
 * @param {number} age - Milliseconds since measurement
 * @param {number} interval - Configured minutes
 */
export const freshness = (age, interval) => {
  if (age >= 3600000) {
    return 'stale';
  }
  return interval > 0 && age >= interval * 120000 ? 'aging' : 'fresh';
};
/**
 * Explain why a reading may be out of date.
 * @param {Probe} [probe] - Latest check
 */
const explain = probe => {
  if (probe?.error) {
    return `Last probe failed · ${probe.error}`;
  }
  return probe?.interval === 0
    ? 'Scheduled refresh is off.'
    : 'Time of the oldest displayed measurement. A provider may omit some windows.';
};

/**
 * An account's usage windows as meters that turn red near the limit, with
 * when they were last reported. A window whose reset has passed shows empty.
 *
 * @param {{ windows: UsageWindow[] | undefined, probe?:Probe,empty?: string }} props - The
 * windows, and what to say when there are none
 * @returns {Markup} The meters
 */
export const UsageWindows = ({ windows, probe, empty = 'None reported' }) => {
  const list = sorted(windows ?? []);
  const passive =
    probe?.supported === false
      ? 'Usage only updates when the account runs.'
      : '';
  const reason = passive || explain(probe);
  if (list.length === 0) {
    return html`<span class="muted small" title=${reason}
      >${passive || empty}</span
    >`;
  }

  const now = Date.now();
  const oldest = Math.min(...list.map(window => window.observedAt));

  const state = freshness(now - oldest, probe?.interval ?? 10);
  return html`<div class="usage-windows">
    ${list.map(
      window =>
        html`<${Meter}
          label=${WINDOW_LABELS[window.kind] ?? window.kind}
          value=${window.resetsAt !== null && window.resetsAt <= now ? 0 : window.usedPercent}
          detail=${detailOf(window, now)}
        />`
    )}
    <span class=${`small usage-age ${state}`} title=${reason}
      >As of
      <${Time} at=${oldest} />${state === 'stale' ? ' · stale' : ''}</span
    >
    ${passive ? html`<span class="muted small">${passive}</span>` : null}
  </div>`;
};

/**
 * The usage windows of every account, by account id, from GET /usage/limits.
 *
 * @returns {Map<string, {windows:UsageWindow[],usageProbe?:Probe}>} The windows; empty until loaded or
 * when the daemon could not say
 */
export const useWindowsByAccount = () => {
  const limits = useResource(
    signal => api.get('/usage/limits', { signal }),
    [],
    { intervalMs: 60000 }
  );
  /** @type {any[]} */
  const records = limits.data?.limits ?? [];

  return new Map(records.map(record => [record.accountId, record]));
};
