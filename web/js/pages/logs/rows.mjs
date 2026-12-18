import { bytes } from '../../lib/format.mjs';
import { describeEvent } from '../overview/event-lines.mjs';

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

/** The longest description kept, which the tooltip shows whole. */
const DESCRIPTION_MAX = 600;

/**
 * An event type in words: `node.capabilities` reads `Node capabilities`.
 *
 * @param {string} type - The type
 * @returns {string} The words
 */
const words = type => {
  const text = type.replaceAll(/[._]/g, ' ');

  return text.charAt(0).toUpperCase() + text.slice(1);
};

/**
 * Text an event's data carries for people, else its data in short.
 *
 * @param {Record<string, any>} data - The data
 * @returns {string} The text
 */
const dataText = data => {
  const text = [data.text, data.msg, data.title, data.error, data.summary].find(
    value => typeof value === 'string' && value
  );

  if (text) {
    return text;
  }

  if (typeof data.state === 'string') {
    return data.previous ? `${data.previous} → ${data.state}` : data.state;
  }

  return Object.keys(data).length > 0 ? JSON.stringify(data) : '';
};

/**
 * What a daemon error says: where, what and why.
 *
 * @param {Record<string, any>} data - A `daemon.log` event's data
 * @returns {{ event: string, description: string }} The words
 */
const daemonWords = data => ({
  event: data.level === 'fatal' ? 'Daemon failed' : 'Daemon error',
  description: [
    data.component ? `${data.component}:` : '',
    data.msg,
    data.error ? `(${data.error})` : '',
  ]
    .filter(Boolean)
    .join(' '),
});

/**
 * What a janitor pass deleted.
 *
 * @param {Record<string, any>} data - A `janitor.pass` event's data
 * @returns {{ event: string, description: string }} The words
 */
const janitorWords = data => {
  const rows = Object.values(data.pruned ?? {}).reduce(
    (sum, count) => sum + (typeof count === 'number' ? count : 0),
    0
  );

  return {
    event: 'Janitor pass',
    description: `Deleted ${rows} rows and ${data.actions ?? 0} files or folders, freed ${bytes(data.freedBytes ?? 0)}`,
  };
};

/**
 * What and about what, for the events the activity feed has no words for.
 *
 * @param {LogEntry} entry - An event
 * @param {(id: string) => string} nodeName - A node's name from its id
 * @returns {{ event: string, description: string } | null} The words, null
 * for the feed's
 */
const ownWords = (entry, nodeName) => {
  const data = entry.data ?? {};

  switch (entry.type) {
    case 'daemon.log':
      return daemonWords(data);
    case 'node.tunnel':
      return {
        event: data.state === 'down' ? 'Tunnel down' : 'Tunnel up',
        description: `${nodeName(String(data.nodeId ?? entry.subject?.id ?? ''))}${data.resumed ? ', resumed' : ''}`,
      };
    case 'janitor.pass':
      return janitorWords(data);
    default:
      return null;
  }
};

/**
 * A log entry as the table shows it.
 *
 * @param {LogEntry} entry - The entry
 * @param {(id: string) => string} nodeName - A node's name from its id
 * @returns {LogRow} The row
 */
export const toRow = (entry, nodeName) => {
  const base = {
    id: entry.id,
    category: CATEGORY_LABELS[entry.category] ?? entry.category,
    type: entry.type,
    level: entry.level,
    node: entry.nodeId ? nodeName(entry.nodeId) : '',
    at: entry.at,
    fresh: entry.fresh,
  };

  if (entry.source === 'audit') {
    const who = entry.actor ? `${entry.actor.name} via ${entry.actor.via}` : '';
    const target = entry.subject ? ` on ${entry.subject.id}` : '';

    return {
      ...base,
      event: words(entry.type),
      description: `${who}${target}`,
    };
  }

  const own = ownWords(entry, nodeName);
  const line = describeEvent(
    /** @type {LiveEvent} */ (/** @type {unknown} */ (entry))
  );
  const known = line.label !== entry.type;
  const description =
    own?.description ??
    [known ? (line.text ?? line.name) : dataText(entry.data ?? {}), line.note]
      .filter(Boolean)
      .join(' · ');

  return {
    ...base,
    event: own?.event ?? (known ? line.label : words(entry.type)),
    description: description.slice(0, DESCRIPTION_MAX),
    href: line.href,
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
