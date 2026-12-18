// `git_accounts` gains the `cli` method: accounts signed in with gh or glab,
// whose token Vespiary reads from that login. SQLite can only change a CHECK
// by rebuilding the table.
export const id = '014_git_cli_accounts';

const METHODS = "('github-app', 'token', 'oauth', 'ssh', 'cli')";

const COLUMNS =
  'id, label, host, host_type, api_url, method, username, secret_ref, app_id, client_id, public_key, is_default, expires_at, last_check, created_at, updated_at';

export const sqlite = `
CREATE TABLE git_accounts_next (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL,
  host_type TEXT NOT NULL CHECK (host_type IN ('github', 'gitlab', 'gitea', 'generic')),
  api_url TEXT,
  method TEXT NOT NULL CHECK (method IN ${METHODS}),
  username TEXT,
  secret_ref TEXT,
  app_id TEXT,
  client_id TEXT,
  public_key TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  expires_at BIGINT,
  last_check TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
INSERT INTO git_accounts_next (${COLUMNS}) SELECT ${COLUMNS} FROM git_accounts;
DROP TABLE git_accounts;
ALTER TABLE git_accounts_next RENAME TO git_accounts;
`;

export const postgres = `
ALTER TABLE git_accounts DROP CONSTRAINT IF EXISTS git_accounts_method_check;
ALTER TABLE git_accounts ADD CONSTRAINT git_accounts_method_check CHECK (method IN ${METHODS});
`;
