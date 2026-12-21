import { dialects } from './dialect.mjs';

export const id = '058_tunnel_sessions';

export const { sqlite, postgres } = dialects(`
ALTER TABLE nodes ADD COLUMN tunnel_seen INTEGER NOT NULL DEFAULT 0;
-- Old events may already have expired. Only claim a first session for a
-- satellite whose enrollment we observed from the start.
UPDATE nodes SET tunnel_seen = 1 WHERE role = 'satellite';
CREATE TABLE tunnel_sessions (
  seq {{SERIAL}},
  id TEXT UNIQUE NOT NULL,
  hub_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  node_name TEXT,
  connected_at BIGINT NOT NULL,
  disconnected_at BIGINT,
  duration_ms BIGINT,
  close_code INTEGER,
  reason TEXT,
  first_connection INTEGER NOT NULL,
  remote_kind TEXT NOT NULL,
  version TEXT NOT NULL,
  min_ms INTEGER,
  max_ms INTEGER
);
CREATE INDEX tunnel_history ON tunnel_sessions(hub_id, connected_at, seq);
CREATE INDEX tunnel_by_node ON tunnel_sessions(node_id, connected_at, seq);
`);
