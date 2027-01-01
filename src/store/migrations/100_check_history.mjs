import { dialects } from './dialect.mjs';

export const id = '100_check_history';

// `test` is empty for the step itself, and `branch` where none has the work
// yet. `event` is what started a run on GitHub. `node` ran the job. `job_id` has no foreign key: results
// outlive their job.
export const { sqlite, postgres } = dialects(`
CREATE TABLE check_history (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item TEXT NOT NULL,
  run TEXT NOT NULL,
  test TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  folder TEXT NOT NULL,
  job_id TEXT,
  node TEXT NOT NULL,
  sha TEXT,
  branch TEXT NOT NULL,
  event TEXT NOT NULL,
  landed INTEGER NOT NULL,
  at BIGINT NOT NULL,
  duration_ms BIGINT,
  result TEXT NOT NULL,
  failures INTEGER,
  PRIMARY KEY (project_id, item, run, test)
);
CREATE INDEX check_history_counted ON check_history(project_id, item, at, run, result) WHERE test = '' AND landed = 1;
CREATE INDEX check_history_waiting ON check_history(project_id, sha) WHERE landed = 0;
CREATE INDEX check_history_at ON check_history(at);
`);
