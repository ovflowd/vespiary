import { hasErrorCode } from '#core/errors.mjs';

import { formatTime } from './format.mjs';

/** @import { Client, Column } from './types.d.ts' */

/** How each usage window kind reads in a table. */
const WINDOW_LABELS = Object.freeze(
  /** @type {Record<string, string>} */ ({
    session: '5h',
    weekly: 'week',
    weekly_opus: 'week (Opus)',
    weekly_sonnet: 'week (Sonnet)',
  })
);

/**
 * A usage window kind as a table shows it.
 *
 * @param {string} kind - The kind
 * @returns {string} Its label
 */
const windowLabel = kind => WINDOW_LABELS[kind] ?? kind;

/**
 * One window of an account as a cell: how full it is and when it resets, or
 * that it reset since it was seen.
 *
 * @param {any[]} windows - The account's windows
 * @param {string} kind - The window to show
 * @param {number} [now] - The current time
 * @returns {string} `42% (in 3h)`, `reset`, or `-` when it was never seen
 */
const windowCell = (windows, kind, now = Date.now()) => {
  const window = windows.find(candidate => candidate.kind === kind);
  if (!window) {
    return '-';
  }

  if (window.resetsAt !== null && window.resetsAt <= now) {
    return 'reset';
  }

  const used =
    typeof window.usedPercent === 'number'
      ? `${Math.round(window.usedPercent)}%`
      : '?';

  const markers = (window.thresholds ?? [])
    .map(
      (/** @type {number} */ n) =>
        `${(window.usedPercent >= n ? '✓' : '·') + n}%`
    )
    .join(' ');
  return (
    (window.resetsAt === null
      ? used
      : `${used} (${formatTime(window.resetsAt, now)})`) +
    (markers ? ` ${markers}` : '')
  );
};

/**
 * The usage windows the daemon last saw, or none from a daemon that has no
 * such route yet.
 *
 * @param {Client} client - The daemon
 * @returns {Promise<any[]>} `GET /usage/limits` records
 */
export const fetchLimits = async client => {
  try {
    const body = await client.get('/usage/limits');

    return body.limits ?? [];
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return [];
    }

    throw error;
  }
};

/**
 * Accounts with the usage windows last seen for each.
 *
 * @param {any[]} accounts - `GET /accounts` entries
 * @param {any[]} limits - `GET /usage/limits` records
 * @returns {any[]} The accounts, each with `usageWindows`
 */
export const withWindows = (accounts, limits) => {
  const byAccount = new Map(
    limits
      .filter(record => record.accountId)
      .map(record => [record.accountId, record.windows])
  );

  return accounts.map(account => ({
    ...account,
    usageWindows: byAccount.get(account.id) ?? [],
  }));
};

/**
 * A column of one window of an account's `usageWindows`.
 *
 * @param {string} kind - The window
 * @returns {Column} The column
 */
const windowColumn = kind => ({
  key: windowLabel(kind),
  /**
   * The account's window as a cell.
   *
   * @param {any} row - The account
   * @returns {string} The cell
   */
  get: row => windowCell(row.usageWindows ?? [], kind),
});

/** The `accounts ls` columns for the session and weekly windows. */
export const ACCOUNT_WINDOW_COLUMNS = Object.freeze([
  windowColumn('session'),
  windowColumn('weekly'),
]);

/**
 * The rows of `usage limits`: one per window of every account, and of the
 * providers' own logins for runs without an account.
 *
 * @param {any[]} limits - `GET /usage/limits` records
 * @returns {Record<string, unknown>[]} The rows
 */
export const limitRows = limits =>
  limits.flatMap(record =>
    record.windows.map((/** @type {any} */ window) => ({
      provider: record.provider,
      account: record.label ?? '(node login)',
      window: windowLabel(window.kind),
      used: window.usedPercent,
      markers: (window.thresholds ?? [])
        .map(
          (/** @type {number} */ n) =>
            `${(window.usedPercent >= n ? '✓' : '·') + n}%`
        )
        .join(' '),
      resetsAt: window.resetsAt,
      observedAt: window.observedAt,
    }))
  );

/** The `usage limits` columns. */
export const LIMIT_COLUMNS = Object.freeze(
  /** @type {Column[]} */ ([
    { key: 'provider' },
    { key: 'account' },
    { key: 'window' },
    { key: 'used', format: 'percent', align: 'right' },
    { key: 'markers' },
    { key: 'resets', from: 'resetsAt', format: 'time' },
    { key: 'seen', label: 'as of', from: 'observedAt', format: 'time' },
  ])
);
