/** Severity of a log entry, as stored in `events.level`. */
export const LOG_LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  notice: 30,
  warning: 40,
  error: 50,
  critical: 60,
});

/** @typedef {keyof typeof LOG_LEVELS} LogLevelName */

export const LOG_LEVEL_NAMES = /** @type {LogLevelName[]} */ (
  Object.keys(LOG_LEVELS)
);

/** What a row written before levels were stored reads as. */
export const DEFAULT_LEVEL = LOG_LEVELS.info;

/**
 * Event types only admins read: a daemon error's message is free text a
 * component wrote, which scrubbing may not catch every secret in.
 */
export const ADMIN_EVENT_TYPES = Object.freeze(['daemon.log']);

/** The level of each event type whose level does not depend on its data. */
const TYPE_LEVELS = /** @type {Record<string, number>} */ ({
  'job.progress': LOG_LEVELS.debug,
  'job.moved': LOG_LEVELS.debug,
  'job.updated': LOG_LEVELS.debug,
  'board.updated': LOG_LEVELS.debug,
  'alert.changed': LOG_LEVELS.debug,
  'messaging.inbound': LOG_LEVELS.debug,
  'job.cancelled': LOG_LEVELS.notice,
  'approval.decided': LOG_LEVELS.notice,
  'node.joined': LOG_LEVELS.notice,
  'leader.changed': LOG_LEVELS.notice,
  'settings.changed': LOG_LEVELS.notice,
  'orchestrator.restarted': LOG_LEVELS.notice,
  'job.failed': LOG_LEVELS.warning,
  'job.requeued': LOG_LEVELS.warning,
  'job.parked': LOG_LEVELS.warning,
  'approval.expired': LOG_LEVELS.warning,
  'node.left': LOG_LEVELS.warning,
});

/** The level an `alert` event's `data.level` stands for. */
const ALERT_LEVELS = /** @type {Record<string, number>} */ ({
  info: LOG_LEVELS.info,
  warn: LOG_LEVELS.warning,
  error: LOG_LEVELS.error,
});

/** The level a `daemon.log` event's pino level stands for. */
const DAEMON_LEVELS = /** @type {Record<string, number>} */ ({
  error: LOG_LEVELS.error,
  fatal: LOG_LEVELS.critical,
});

/** The category of each event type prefix; the first match wins. */
const CATEGORY_PREFIXES = /** @type {const} */ ([
  ['alert', 'alerts'],
  ['job.', 'jobs'],
  ['queue.', 'jobs'],
  ['request.', 'requests'],
  ['approval.', 'approvals'],
  ['orchestrator.', 'orchestrator'],
  ['board.', 'orchestrator'],
  ['node.', 'cluster'],
  ['leader.', 'cluster'],
  ['runner.', 'runners'],
  ['git.', 'sources'],
  ['ci.', 'sources'],
  ['source.', 'sources'],
  ['messaging.', 'messaging'],
]);

/** Every category a log entry can have, audit entries' `admin` last. */
export const LOG_CATEGORIES = /** @type {const} */ ([
  'alerts',
  'jobs',
  'requests',
  'approvals',
  'orchestrator',
  'cluster',
  'runners',
  'sources',
  'messaging',
  'system',
  'admin',
]);

/** @typedef {(typeof LOG_CATEGORIES)[number]} LogCategory */

/**
 * How severe an event is: a level by type, an alert's own level, and a chat
 * channel that failed or a daemon error by their data.
 *
 * @param {string} type - The event type
 * @param {Record<string, unknown>} [data] - The event's data
 * @returns {number} One of `LOG_LEVELS`
 */
export const levelOf = (type, data = {}) => {
  switch (type) {
    case 'alert':
      return ALERT_LEVELS[String(data.level)] ?? LOG_LEVELS.warning;
    case 'daemon.log':
      return DAEMON_LEVELS[String(data.level)] ?? LOG_LEVELS.error;
    case 'node.tunnel':
      return data.state === 'down' ? LOG_LEVELS.warning : LOG_LEVELS.info;
    case 'messaging.status':
      return data.status === 'error' ? LOG_LEVELS.warning : LOG_LEVELS.info;
    default:
      return TYPE_LEVELS[type] ?? DEFAULT_LEVEL;
  }
};

/**
 * The name of a level, rounding one between two down.
 *
 * @param {number | null | undefined} level - A stored level, null for one
 * written before levels were
 * @returns {LogLevelName} Its name
 */
export const levelName = level => {
  const value = level ?? DEFAULT_LEVEL;

  return LOG_LEVEL_NAMES.findLast(name => LOG_LEVELS[name] <= value) ?? 'debug';
};

/**
 * The category an event type belongs to.
 *
 * @param {string} type - The event type
 * @returns {LogCategory} Its category, `system` for the rest
 */
export const categoryOf = type =>
  CATEGORY_PREFIXES.find(([prefix]) => type.startsWith(prefix))?.[1] ??
  'system';

/**
 * The event type prefixes of a category, for a `type LIKE` filter, or null
 * for `system` and `admin`, which are the types no prefix claims and the
 * audit log.
 *
 * @param {LogCategory} category - The category
 * @returns {string[] | null} The prefixes
 */
export const prefixesOf = category =>
  category === 'system' || category === 'admin'
    ? null
    : CATEGORY_PREFIXES.filter(([, name]) => name === category).map(
        ([prefix]) => prefix
      );

/** Every prefix some category other than `system` claims. */
export const CLAIMED_PREFIXES = CATEGORY_PREFIXES.map(([prefix]) => prefix);

/**
 * An event of the `/events` stream as `GET /logs` lists it, so both read the
 * same.
 *
 * @param {{ id: number, at: number, type: string, nodeId?: string | null, subject?: { kind: string, id: string } | null, data?: Record<string, unknown>, level?: string }}
 * event - The stream's event
 * @returns {Record<string, unknown>} The log entry
 */
export const entryOfStreamEvent = event => {
  const level =
    LOG_LEVELS[/** @type {LogLevelName} */ (event.level)] ?? DEFAULT_LEVEL;

  return {
    id: `e${event.id}`,
    source: 'event',
    sourceId: String(event.id),
    at: event.at,
    type: event.type,
    category: categoryOf(event.type),
    level: levelName(level),
    severity: level,
    nodeId: event.nodeId ?? null,
    subject: event.subject ?? null,
    actor: null,
    data: event.data ?? {},
  };
};
