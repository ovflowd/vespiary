import { dialects } from './dialect.mjs';

export const id = '064_standing_approvals';

export const { sqlite, postgres } = dialects(`
CREATE TABLE standing_approvals (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  projects TEXT NOT NULL,
  max_rounds INTEGER NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT
);
CREATE INDEX standing_approvals_match ON standing_approvals(kind, expires_at);
`);
