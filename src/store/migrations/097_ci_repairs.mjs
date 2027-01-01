import { dialects } from './dialect.mjs';

export const id = '097_ci_repairs';

export const { sqlite, postgres } = dialects(`
ALTER TABLE ci_steps ADD COLUMN left_at BIGINT;
CREATE TABLE ci_repair_steps (
  id TEXT PRIMARY KEY,
  repair TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  branch TEXT NOT NULL,
  workflow_id BIGINT NOT NULL,
  job TEXT NOT NULL,
  opened_at BIGINT NOT NULL,
  closed_at BIGINT,
  run_id BIGINT NOT NULL,
  attempt INTEGER NOT NULL,
  verdict TEXT,
  judged_at BIGINT,
  cause_job TEXT,
  repaired_at BIGINT,
  told TEXT,
  notice TEXT,
  waits_since BIGINT,
  looked_again BIGINT,
  UNIQUE (repair, workflow_id, job)
);
CREATE INDEX ci_repair_steps_project ON ci_repair_steps(project_id, closed_at);
`);
