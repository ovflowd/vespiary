import { dialects } from './dialect.mjs';

// Remote runners: one pool per node and kind, its slots, and the messages
// runner sessions send each other. `api_tokens` gains the `runner` role, which
// SQLite can only add to a CHECK by rebuilding the table.
export const id = '004_runners';

const TABLES = `
CREATE TABLE runner_pools (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE,
  desired TEXT NOT NULL CHECK (desired IN ('running', 'drained', 'stopped')),
  instances INTEGER NOT NULL,
  label TEXT,
  mcp_enabled INTEGER NOT NULL DEFAULT 1,
  options {{JSON}} NOT NULL DEFAULT '{}',
  secret_ref TEXT,
  secret_version INTEGER NOT NULL DEFAULT 0,
  restart_generation INTEGER NOT NULL DEFAULT 0,
  status {{JSON}} NOT NULL DEFAULT '{}',
  observed_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (node_id, kind)
);

CREATE TABLE runner_slots (
  pool_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  desired TEXT NOT NULL CHECK (desired IN ('running', 'drained', 'stopped')),
  status {{JSON}} NOT NULL DEFAULT '{}',
  token_id TEXT,
  observed_at BIGINT,
  PRIMARY KEY (pool_id, n)
);

CREATE TABLE runner_messages (
  id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL,
  from_ref TEXT NOT NULL,
  to_ref TEXT,
  text TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX runner_messages_at ON runner_messages (created_at);
`;

const SQLITE_TOKENS = `
CREATE TABLE api_tokens_next (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'orchestrator', 'agent', 'observer', 'node', 'runner')),
  token_hash TEXT NOT NULL,
  scope TEXT,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT,
  expires_at BIGINT,
  revoked INTEGER NOT NULL DEFAULT 0
);
INSERT INTO api_tokens_next (id, label, role, token_hash, scope, created_at, last_used_at, expires_at, revoked)
  SELECT id, label, role, token_hash, scope, created_at, last_used_at, expires_at, revoked FROM api_tokens;
DROP TABLE api_tokens;
ALTER TABLE api_tokens_next RENAME TO api_tokens;
`;

const POSTGRES_TOKENS = `
ALTER TABLE api_tokens DROP CONSTRAINT IF EXISTS api_tokens_role_check;
ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_role_check
  CHECK (role IN ('admin', 'orchestrator', 'agent', 'observer', 'node', 'runner'));
`;

const tables = dialects(TABLES);

export const sqlite = `${tables.sqlite}${SQLITE_TOKENS}`;
export const postgres = `${tables.postgres}${POSTGRES_TOKENS}`;
