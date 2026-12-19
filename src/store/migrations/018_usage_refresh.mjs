export const id = '018_usage_refresh';
export const sqlite = `
ALTER TABLE accounts ADD COLUMN execution_until BIGINT;
ALTER TABLE accounts ADD COLUMN manual_until BIGINT;
ALTER TABLE accounts ADD COLUMN probe_until BIGINT;
UPDATE accounts SET execution_until = cooldown_until;

CREATE TABLE usage_refresh (
  provider TEXT NOT NULL,
  generation TEXT NOT NULL,
  attempted_at BIGINT NOT NULL,
  next_at BIGINT NOT NULL,
  busy_until BIGINT NOT NULL,
  failures INTEGER NOT NULL,
  error TEXT,
  PRIMARY KEY (provider, generation)
);
`;
export const postgres = sqlite;
