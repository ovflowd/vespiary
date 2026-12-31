import { dialects } from './dialect.mjs';

export const id = '109_stored_tasks';

// `writers` are the people whose words the task has: a job started from it
// counts as asked for by each of them. `job_id` has no foreign key, so a task
// still knows it was started once its job is deleted.
export const { sqlite, postgres } = dialects(`
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'open',
  rank BIGINT NOT NULL,
  person_id TEXT,
  issue {{JSON}},
  issue_url TEXT,
  job_id TEXT,
  writers {{JSON}} NOT NULL,
  created_by TEXT NOT NULL,
  done_by TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX tasks_project ON tasks(project_id, stage, rank);
CREATE UNIQUE INDEX tasks_issue ON tasks(project_id, issue_url) WHERE issue_url IS NOT NULL;
ALTER TABLE jobs ADD COLUMN task_id TEXT;
CREATE INDEX jobs_task ON jobs(task_id) WHERE task_id IS NOT NULL;
ALTER TABLE usage ADD COLUMN task_id TEXT;
`);
