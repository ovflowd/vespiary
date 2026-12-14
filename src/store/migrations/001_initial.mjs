import { dialects } from './dialect.mjs';

// Booleans are INTEGER 0/1 on both drivers (node:sqlite cannot bind booleans);
// services convert.
export const id = '001_initial';

export const { sqlite, postgres } = dialects(`
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value {{JSON}} NOT NULL,
  version INTEGER NOT NULL,
  updated_at BIGINT NOT NULL,
  updated_by TEXT
);

CREATE TABLE secrets (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  nonce {{BLOB}} NOT NULL,
  ciphertext {{BLOB}} NOT NULL,
  tag {{BLOB}} NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  auth_kind TEXT NOT NULL CHECK (auth_kind IN ('api_key', 'oauth_token', 'cli_login')),
  secret_id TEXT REFERENCES secrets (id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  weight INTEGER NOT NULL DEFAULT 1,
  limits {{JSON}} NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL,
  last_used_at BIGINT,
  last_error TEXT,
  last_error_at BIGINT,
  UNIQUE (provider, label)
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('git', 'path')),
  source TEXT NOT NULL,
  default_branch TEXT,
  setup_command TEXT,
  push_branches INTEGER NOT NULL DEFAULT 0,
  labels {{JSON}} NOT NULL DEFAULT '[]',
  provider_overrides {{JSON}} NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('agent', 'review')),
  parent_id TEXT,
  provider TEXT NOT NULL,
  model TEXT,
  account_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('rw', 'ro')),
  base_ref TEXT,
  branch TEXT,
  labels {{JSON}} NOT NULL DEFAULT '[]',
  node_affinity TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  rank {{REAL}} NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  started_at BIGINT,
  finished_at BIGINT,
  available_at BIGINT,
  lease_node TEXT,
  lease_token TEXT,
  lease_expires_at BIGINT,
  exit_code INTEGER,
  error TEXT,
  result_summary TEXT,
  pid INTEGER,
  metadata {{JSON}} NOT NULL DEFAULT '{}'
);
CREATE INDEX jobs_queue_order ON jobs (state, priority DESC, rank, created_at);
CREATE INDEX jobs_lease_expiry ON jobs (state, lease_expires_at);
CREATE INDEX jobs_project ON jobs (project_id, state);
CREATE INDEX jobs_parent ON jobs (parent_id);
CREATE INDEX jobs_lease_node ON jobs (lease_node, state);

-- result.md of a succeeded job, so every node can serve it, not only the one that ran the job.
CREATE TABLE job_results (
  job_id TEXT PRIMARY KEY REFERENCES jobs(id),
  text TEXT NOT NULL,
  at BIGINT NOT NULL
);

CREATE TABLE events (
  id {{SERIAL}},
  at BIGINT NOT NULL,
  type TEXT NOT NULL,
  node_id TEXT NOT NULL,
  subject_kind TEXT,
  subject_id TEXT,
  data {{JSON}} NOT NULL DEFAULT '{}'
);
CREATE INDEX events_type ON events (type, id);
CREATE INDEX events_subject ON events (subject_kind, subject_id, id);
CREATE INDEX events_at ON events (at);

CREATE TABLE usage (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  node_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  account_id TEXT,
  model TEXT,
  role TEXT NOT NULL CHECK (role IN ('orchestrator', 'swarm')),
  input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  cache_read_tokens BIGINT NOT NULL DEFAULT 0,
  cache_write_tokens BIGINT NOT NULL DEFAULT 0,
  reasoning_tokens BIGINT NOT NULL DEFAULT 0,
  cost_usd {{REAL}},
  at BIGINT NOT NULL
);
CREATE INDEX usage_at ON usage (at);
CREATE INDEX usage_job ON usage (job_id);

CREATE TABLE samples (
  id TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('node', 'job', 'orchestrator')),
  subject_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  at BIGINT NOT NULL,
  cpu_pct {{REAL}},
  rss_bytes BIGINT,
  disk_bytes BIGINT,
  data {{JSON}} NOT NULL DEFAULT '{}'
);
CREATE INDEX samples_subject ON samples (subject_kind, subject_id, at);
CREATE INDEX samples_at ON samples (at);

CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT,
  role TEXT NOT NULL CHECK (role IN ('standalone', 'member', 'satellite')),
  labels {{JSON}} NOT NULL DEFAULT '[]',
  capacity INTEGER,
  draining INTEGER NOT NULL DEFAULT 0,
  version TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  stats {{JSON}} NOT NULL DEFAULT '{}'
);

CREATE TABLE leases (
  name TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  epoch BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE requests (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('mcp', 'chat', 'web', 'cli')),
  channel_id TEXT,
  chat_kind TEXT,
  chat_id TEXT,
  person_id TEXT,
  from_label TEXT NOT NULL,
  session_id TEXT,
  account_ref TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
  priority INTEGER NOT NULL DEFAULT 0,
  replies_seen INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX requests_status ON requests (status, created_at);
CREATE INDEX requests_account ON requests (account_ref, status);

CREATE TABLE replies (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES requests (id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  by TEXT NOT NULL,
  at BIGINT NOT NULL,
  delivered_at BIGINT
);
CREATE INDEX replies_request ON replies (request_id, at);
CREATE INDEX replies_undelivered ON replies (delivered_at);

CREATE TABLE board (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  text TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  updated_by TEXT
);

CREATE TABLE people (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  roles {{JSON}} NOT NULL DEFAULT '[]',
  identities {{JSON}} NOT NULL DEFAULT '{}',
  prefer_dm INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);

CREATE TABLE link_codes (
  code TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL
);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail {{JSON}} NOT NULL DEFAULT '{}',
  requested_by TEXT NOT NULL,
  session_id TEXT,
  job_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'denied', 'expired', 'cancelled')),
  decided_by TEXT,
  decided_via TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  decided_at BIGINT
);
CREATE INDEX approvals_state ON approvals (state, expires_at);

CREATE TABLE approval_messages (
  approval_id TEXT NOT NULL REFERENCES approvals (id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (channel_id, message_id)
);
CREATE INDEX approval_messages_approval ON approval_messages (approval_id);

CREATE TABLE webauthn_credentials (
  id TEXT PRIMARY KEY,
  user_label TEXT NOT NULL,
  public_key {{BLOB}} NOT NULL,
  counter BIGINT NOT NULL DEFAULT 0,
  transports {{JSON}} NOT NULL DEFAULT '[]',
  aaguid TEXT,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT
);

CREATE TABLE web_sessions (
  id_hash TEXT PRIMARY KEY,
  credential_id TEXT REFERENCES webauthn_credentials (id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX web_sessions_expiry ON web_sessions (expires_at);

CREATE TABLE setup_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  completed INTEGER NOT NULL DEFAULT 0,
  setup_code_hash TEXT,
  setup_code_expires_at BIGINT
);

CREATE TABLE registration_invites (
  code_hash TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'orchestrator', 'agent', 'observer', 'node')),
  token_hash TEXT NOT NULL,
  scope TEXT,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT,
  expires_at BIGINT,
  revoked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE audit (
  id TEXT PRIMARY KEY,
  at BIGINT NOT NULL,
  actor TEXT NOT NULL,
  via TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  data {{JSON}} NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_at ON audit (at);

CREATE TABLE kv (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (namespace, key)
);
`);
