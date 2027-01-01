import { dialects } from './dialect.mjs';

export const id = '095_ci_steps';

export const { sqlite, postgres } = dialects(`
CREATE TABLE ci_steps (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  branch TEXT NOT NULL,
  workflow_id BIGINT NOT NULL,
  workflow TEXT NOT NULL,
  job TEXT NOT NULL,
  config TEXT NOT NULL,
  notice TEXT NOT NULL,
  cause TEXT NOT NULL,
  sha TEXT NOT NULL,
  url TEXT NOT NULL,
  run_id BIGINT NOT NULL,
  attempt INTEGER NOT NULL,
  job_id BIGINT,
  opened_at BIGINT NOT NULL,
  UNIQUE (project_id, branch, workflow_id, job)
);
`);
