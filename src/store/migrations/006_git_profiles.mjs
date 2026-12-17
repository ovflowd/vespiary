import { dialects } from './dialect.mjs';

// Git accounts (how Vespiary reaches a host), profiles (who commits and how it
// signs) and the account and profile each project uses. Secrets stay in the
// `secrets` table, referenced as `secret:<id>`.
export const id = '006_git_profiles';

const TABLES = `
CREATE TABLE git_accounts (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL,
  host_type TEXT NOT NULL CHECK (host_type IN ('github', 'gitlab', 'gitea', 'generic')),
  api_url TEXT,
  method TEXT NOT NULL CHECK (method IN ('github-app', 'token', 'oauth', 'ssh')),
  username TEXT,
  secret_ref TEXT,
  app_id TEXT,
  client_id TEXT,
  public_key TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  expires_at BIGINT,
  last_check {{JSON}},
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE git_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  user_name TEXT NOT NULL,
  user_email TEXT NOT NULL,
  signing TEXT NOT NULL CHECK (signing IN ('none', 'signer', 'ssh', 'gpg')),
  public_key TEXT,
  key_id TEXT,
  secret_ref TEXT,
  signer_socket TEXT,
  account_id TEXT,
  hosts {{JSON}} NOT NULL DEFAULT '[]',
  is_default INTEGER NOT NULL DEFAULT 0,
  last_check {{JSON}},
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE git_mappings (
  project_id TEXT PRIMARY KEY,
  account_id TEXT,
  profile_id TEXT,
  tools INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);
`;

const tables = dialects(TABLES);

export const sqlite = tables.sqlite;
export const postgres = tables.postgres;
