// A closed request keeps who closed it and when, so the dashboard can say so
// and a reopen can clear it. Requests closed before take the time and closer
// of their last `request.closed` event while the events log still has it, and
// their last update time otherwise.
export const id = '012_request_closed';

const COLUMNS = `
ALTER TABLE requests ADD COLUMN closed_at BIGINT;
ALTER TABLE requests ADD COLUMN closed_by TEXT;
`;

/**
 * The backfill, with how each dialect reads the event's `by`.
 *
 * @param {string} by - The SQL expression of the event data's `by`
 * @returns {string} The UPDATE statement
 */
const backfill = by => `
UPDATE requests SET
  closed_at = COALESCE((SELECT e.at FROM events e
    WHERE e.type = 'request.closed' AND e.subject_kind = 'request' AND e.subject_id = requests.id
    ORDER BY e.id DESC LIMIT 1), updated_at),
  closed_by = (SELECT ${by} FROM events e
    WHERE e.type = 'request.closed' AND e.subject_kind = 'request' AND e.subject_id = requests.id
    ORDER BY e.id DESC LIMIT 1)
WHERE status = 'closed';
`;

export const sqlite = `
${COLUMNS}
${backfill(`CASE WHEN json_valid(e.data) THEN json_extract(e.data, '$.by') END`)}
`;

export const postgres = `
${COLUMNS}
${backfill(`e.data ->> 'by'`)}
`;
