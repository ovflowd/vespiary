import { dialects } from './dialect.mjs';

// Project sources: SFTP, SCP and Samba remotes (`file_remotes`), the writes
// back to them waiting for or past their approval (`source_writes`), and a
// cache of Git hosts' repository listings that is safe to drop at any time.
// `projects.source_kind` gains the file kinds, which SQLite can only add to a
// CHECK by rebuilding the table.
export const id = '007_project_sources';

const TABLES = `
CREATE TABLE file_remotes (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('sftp', 'scp', 'smb')),
  name TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL,
  port INTEGER,
  username TEXT NOT NULL,
  share TEXT,
  domain TEXT,
  root TEXT NOT NULL DEFAULT '.',
  protection TEXT NOT NULL DEFAULT 'encrypt' CHECK (protection IN ('encrypt', 'sign')),
  auth TEXT NOT NULL CHECK (auth IN ('key', 'password')),
  secret_ref TEXT,
  host_key {{JSON}},
  labels {{JSON}} NOT NULL DEFAULT '[]',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE source_writes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  approval_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'applying', 'applied', 'conflict', 'failed', 'denied')),
  base_commit TEXT NOT NULL,
  head_commit TEXT NOT NULL,
  target {{JSON}} NOT NULL DEFAULT '{}',
  changes {{JSON}} NOT NULL,
  skipped {{JSON}} NOT NULL DEFAULT '[]',
  conflicts {{JSON}} NOT NULL DEFAULT '[]',
  error TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX source_writes_node_state ON source_writes (node_id, state);
CREATE INDEX source_writes_project ON source_writes (project_id, created_at);

CREATE TABLE integration_cache (
  integration_id TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  body {{JSON}} NOT NULL,
  fetched_at BIGINT NOT NULL,
  PRIMARY KEY (integration_id, cache_key)
);
`;

const SQLITE_PROJECTS = `
CREATE TABLE projects_next (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('git', 'path', 'sftp', 'scp', 'smb')),
  source TEXT NOT NULL,
  default_branch TEXT,
  setup_command TEXT,
  push_branches INTEGER NOT NULL DEFAULT 0,
  labels TEXT NOT NULL DEFAULT '[]',
  provider_overrides TEXT NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL,
  remote_id TEXT,
  sync TEXT NOT NULL DEFAULT '{}'
);
INSERT INTO projects_next (id, name, source_kind, source, default_branch, setup_command, push_branches, labels,
    provider_overrides, created_at)
  SELECT id, name, source_kind, source, default_branch, setup_command, push_branches, labels, provider_overrides,
    created_at FROM projects;
DROP TABLE projects;
ALTER TABLE projects_next RENAME TO projects;
`;

const POSTGRES_PROJECTS = `
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_source_kind_check;
ALTER TABLE projects ADD CONSTRAINT projects_source_kind_check
  CHECK (source_kind IN ('git', 'path', 'sftp', 'scp', 'smb'));
ALTER TABLE projects ADD COLUMN remote_id TEXT;
ALTER TABLE projects ADD COLUMN sync JSONB NOT NULL DEFAULT '{}';
`;

const tables = dialects(TABLES);

export const sqlite = `${tables.sqlite}${SQLITE_PROJECTS}`;
export const postgres = `${tables.postgres}${POSTGRES_PROJECTS}`;
