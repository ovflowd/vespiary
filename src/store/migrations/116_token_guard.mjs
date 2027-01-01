import { dialects } from './dialect.mjs';

export const id = '116_token_guard';

// Where each token was used from and how often, for a person to judge it.
// `token_id` is the token, or the scope of one that is replaced again and
// again (a signed-in client, the orchestrator), so it has no foreign key.
export const { sqlite, postgres } = dialects(`
CREATE TABLE token_sources (
  token_id TEXT NOT NULL,
  address TEXT NOT NULL,
  client TEXT NOT NULL,
  relayed INTEGER NOT NULL DEFAULT 0,
  first_seen BIGINT NOT NULL,
  last_seen BIGINT NOT NULL,
  requests BIGINT NOT NULL,
  allowed_by TEXT,
  PRIMARY KEY (token_id, address)
);
CREATE TABLE token_activity (
  token_id TEXT NOT NULL,
  hour BIGINT NOT NULL,
  kind TEXT NOT NULL,
  requests BIGINT NOT NULL,
  PRIMARY KEY (token_id, hour, kind)
);
CREATE INDEX token_activity_hour ON token_activity(hour);
`);
