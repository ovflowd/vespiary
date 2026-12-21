import { dialects } from './dialect.mjs';

export const id = '068_issue_links';
export const previousId = '032_issue_links';
export const developmentId = '044_issue_links';

export const { sqlite, postgres } = dialects(`
ALTER TABLE jobs ADD COLUMN issue_links {{JSON}};
CREATE TABLE job_comments (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  author TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX job_comments_job ON job_comments(job_id, id);
CREATE TABLE issue_deliveries (key TEXT PRIMARY KEY, created_at BIGINT NOT NULL);
`);
