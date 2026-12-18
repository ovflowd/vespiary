// Every event gets a severity, so the Logs page and `GET /logs` can filter by
// it in SQL. Events written before are backfilled from their type, and an
// alert or a chat channel's status from its data; the levels are those of
// `src/services/log-levels.mjs` when this migration was written. Only rows
// whose level is not info are touched: a NULL level already reads as info.
export const id = '011_event_levels';

const COLUMN = 'ALTER TABLE events ADD COLUMN level SMALLINT;';

const DEBUG = `'job.progress', 'job.moved', 'job.updated', 'board.updated', 'messaging.inbound'`;
const NOTICE = `'job.cancelled', 'approval.decided', 'node.joined', 'leader.changed', 'settings.changed', 'orchestrator.restarted'`;
const WARNING = `'job.failed', 'job.requeued', 'job.parked', 'approval.expired', 'node.left'`;

/**
 * The backfill, with how each dialect reads a field of `data`.
 *
 * @param {(field: string) => string} field - The SQL expression of a
 * `data` field
 * @returns {string} The UPDATE statement
 */
const backfill = field => `
UPDATE events SET level = CASE
  WHEN type IN (${DEBUG}) THEN 10
  WHEN type IN (${NOTICE}) THEN 30
  WHEN type IN (${WARNING}) THEN 40
  WHEN type = 'messaging.status' THEN 40
  ELSE CASE ${field('level')} WHEN 'info' THEN 20 WHEN 'error' THEN 50 ELSE 40 END
END
WHERE type IN (${DEBUG}, ${NOTICE}, ${WARNING})
  OR (type = 'alert' AND ${field('level')} IS DISTINCT FROM 'info')
  OR (type = 'messaging.status' AND ${field('status')} = 'error');
`;

export const sqlite = `
${COLUMN}
${backfill(name => `(CASE WHEN json_valid(data) THEN json_extract(data, '$.${name}') END)`)}
`;

export const postgres = `
${COLUMN}
${backfill(name => `(data ->> '${name}')`)}
`;
