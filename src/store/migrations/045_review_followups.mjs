export const id = '045_review_followups';

export const sqlite = `
CREATE TABLE review_followups (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  work_id TEXT NOT NULL,
  review_id TEXT NOT NULL,
  head TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  finding TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  dismissed_at BIGINT,
  issue_url TEXT,
  private_context INTEGER NOT NULL,
  UNIQUE (work_id, fingerprint)
);
CREATE INDEX review_followups_project ON review_followups(project_id, created_at, id);
`;
export const postgres = sqlite;
