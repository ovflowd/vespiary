// `api_tokens` gains the `operator` role: day-to-day control over MCP for
// people's own agents, without settings, accounts or secrets. SQLite can only
// change a CHECK by rebuilding the table.
export const id = '008_operator_role';

const ROLES =
  "('admin', 'orchestrator', 'agent', 'observer', 'node', 'runner', 'operator')";

export const sqlite = `
CREATE TABLE api_tokens_next (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ${ROLES}),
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

export const postgres = `
ALTER TABLE api_tokens DROP CONSTRAINT IF EXISTS api_tokens_role_check;
ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_role_check CHECK (role IN ${ROLES});
`;
