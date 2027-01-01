import { dialects } from './dialect.mjs';

export const id = '110_task_links';

// `task_linked` marks a job that somebody added to a task, which counts for it
// however old it is. `from_issue` marks a task whose title came from the Git
// host, so nobody here wrote it.
export const { sqlite, postgres } = dialects(`
ALTER TABLE jobs ADD COLUMN task_linked INTEGER NOT NULL DEFAULT 0;
CREATE INDEX jobs_task_linked ON jobs(task_id) WHERE task_linked = 1;
ALTER TABLE tasks ADD COLUMN from_issue INTEGER NOT NULL DEFAULT 0;
`);
