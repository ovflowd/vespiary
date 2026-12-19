import { dataId } from '../security/names.mjs';
import { message } from './messages.mjs';
import { fields, label, words } from './references.mjs';
/** @import { LogRow } from '../../components/log-table.mjs' */
/** @import { LiveEvent } from '../../types.d.ts' */

/**
 * One entry of `GET /logs`, or an event of the stream made one.
 *
 * @typedef {object} LogEntry
 * @property {string} id - `e<id>` or `a<id>`
 * @property {'event' | 'audit'} source - The table it is from
 * @property {number} at - When
 * @property {string} type - Event type or audit action
 * @property {string} category - e.g. `jobs`
 * @property {string} level - e.g. `warning`
 * @property {string | null} nodeId - The node that wrote it
 * @property {{ kind: string, id: string } | null} subject - What it is about
 * @property {{ name: string, via: string } | null} [actor] - Who, for an
 * audit entry
 * @property {Record<string, any>} data - Its data
 * @property {boolean} [fresh] - Arrived live since the page loaded
 */

/** The categories of the log, as the filter chips name them. */
export const CATEGORY_LABELS = /** @type {Record<string, string>} */ ({
  alerts: 'Alerts',
  jobs: 'Jobs',
  requests: 'Requests',
  approvals: 'Approvals',
  orchestrator: 'Orchestrator',
  cluster: 'Cluster',
  runners: 'Runners',
  sources: 'Sources',
  messaging: 'Messaging',
  system: 'System',
  admin: 'Admin',
});

/** The levels, lowest first. */
export const LEVELS = [
  'debug',
  'info',
  'notice',
  'warning',
  'error',
  'critical',
];

/**
 * A log entry as the table shows it.
 * @param {LogEntry} entry - The record
 * @param {Map<string,string>} names - Display names
 * @returns {LogRow} The row
 */
export const toRow = (entry, names) => {
  try {
    return formatRow(entry, names);
  } catch {
    const event = words(entry.type);
    return {
      id: entry.id,
      at: entry.at,
      category: entry.category,
      type: entry.type,
      level: entry.level,
      node: '',
      event,
      description: event,
      parts: [event],
      tooltip: event,
    };
  }
};

/**
 * @param {LogEntry} entry - The record
 * @param {Map<string,string>} names - Display names
 * @returns {LogRow} The row
 */
const formatRow = (entry, names) => {
  const formatted = message(entry, names);
  const parts = formatted?.parts ?? [
    fields(entry.data, names) || words(entry.type),
  ];
  const description = parts
    .map(part => (typeof part === 'string' ? part : part.text))
    .join('');
  const details = [
    entry.actor?.name,
    entry.actor?.via,
    entry.subject?.id,
    entry.nodeId,
    fields(entry.data),
  ].filter(Boolean);
  return {
    id: entry.id,
    category: CATEGORY_LABELS[entry.category] ?? entry.category,
    type: entry.type,
    level: entry.level,
    node: entry.nodeId
      ? (label(names, dataId('nodeId', entry.nodeId)) ?? 'Unknown node')
      : '',
    at: entry.at,
    fresh: entry.fresh,
    event: formatted?.label ?? words(entry.type),
    description,
    parts,
    tooltip: [description, ...details].join('\n'),
    href: formatted?.href,
  };
};

/**
 * A stream event as a log entry.
 *
 * @param {LiveEvent} event - The event
 * @returns {LogEntry} The entry
 */
export const fromLive = event => ({
  id: `e${event.id}`,
  source: 'event',
  at: event.at,
  type: event.type,
  category: event.category ?? 'system',
  level: event.level ?? 'info',
  nodeId: event.nodeId,
  subject: event.subject,
  data: event.data,
});

/**
 * The cursor of `GET /logs` that continues after an entry.
 *
 * @param {LogEntry} entry - The entry
 * @returns {string} The cursor
 */
export const cursorOf = entry =>
  `${entry.at}:${entry.source}:${entry.id.slice(1)}`;

/**
 * The filters of the page, as its query string names them.
 *
 * @typedef {object} LogFilters
 * @property {string} category - One category, or empty for all
 * @property {string} level - The lowest level shown
 * @property {string} q - Text to find
 * @property {string} project - A project id, or empty
 * @property {string} node - A node id, or empty
 * @property {string} since - `1h`, `24h`, `7d`, `30d`, or empty for any
 */

/**
 * Whether a live entry passes the page's filters; text and project read its
 * data as the daemon does, roughly.
 *
 * @param {LogEntry} entry - The entry
 * @param {LogFilters} filters - The filters
 * @returns {boolean} True to show it
 */
export const passes = (entry, filters) =>
  (!filters.category || entry.category === filters.category) &&
  LEVELS.indexOf(entry.level) >= LEVELS.indexOf(filters.level) &&
  (!filters.node || entry.nodeId === filters.node) &&
  (!filters.project || entry.data?.projectId === filters.project) &&
  (!filters.q ||
    `${entry.type} ${JSON.stringify(entry.data ?? {})}`
      .toLowerCase()
      .includes(filters.q.toLowerCase()));

/**
 * The query of `GET /logs` for the filters.
 *
 * @param {LogFilters} filters - The filters
 * @param {string | null} before - The cursor of the page to read
 * @returns {URLSearchParams} The query
 */
export const logsQuery = (filters, before) => {
  const query = new URLSearchParams({ limit: '100', minLevel: filters.level });
  const optional = {
    categories: filters.category,
    q: filters.q,
    project: filters.project,
    node: filters.node,
    since: filters.since,
    before,
  };

  for (const [key, value] of Object.entries(optional)) {
    if (value) {
      query.set(key, value);
    }
  }

  return query;
};
