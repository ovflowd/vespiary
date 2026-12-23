export const id = '077_alert_lifecycle';

// `alert_reason` says why an alert is over, `alert_closed_at` that nothing
// checks it again. Alerts older than a week expire here, measured from the
// newest event, and the daemon's first pass judges the rest. SQLite would pick
// `events_type` over an index that leaves `type` out.
export const sqlite = `
ALTER TABLE events ADD COLUMN alert_reason TEXT;
ALTER TABLE events ADD COLUMN alert_closed_at BIGINT;
UPDATE events SET alert_reason = 'Expired', alert_closed_at = at
  WHERE type = 'alert' AND at < (SELECT MAX(at) FROM events) - 604800000;
CREATE INDEX events_open_alerts ON events (type, id)
  WHERE type = 'alert' AND alert_closed_at IS NULL;
`;
export const postgres = sqlite;
