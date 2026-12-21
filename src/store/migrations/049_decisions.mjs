export const id = '049_decisions';
export const replaces = '035_decisions';

export const sqlite = `
ALTER TABLE approvals ADD COLUMN decision_key TEXT;
ALTER TABLE approvals ADD COLUMN reminded_at BIGINT;
ALTER TABLE approvals ADD COLUMN decision_woken_at BIGINT;
CREATE TABLE review_extensions (
  job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  rounds INTEGER NOT NULL,
  cancelled_at BIGINT
);
CREATE UNIQUE INDEX approvals_decision_key ON approvals(decision_key);
`;
export const postgres = sqlite;
