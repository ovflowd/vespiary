export const id = '081_enqueue_default';

// Older jobs cannot prove which branch was the default at enqueue time.
// An empty string records a project with no configured default.
export const sqlite = 'ALTER TABLE jobs ADD COLUMN enqueue_default TEXT;';
export const postgres = sqlite;
