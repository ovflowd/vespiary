import { dialects } from './dialect.mjs';

export const id = '115_task_states';

// How far a task is, kept on it so that a list reads no job. The defaults are
// right for a task without jobs, also one that an older version adds after a
// rollback. Only the services can work out the others, so those wait as
// `needs-you` until the daemon settles them, which it does before it listens.
export const { sqlite, postgres } = dialects(`
ALTER TABLE tasks ADD COLUMN state TEXT NOT NULL DEFAULT 'todo';
ALTER TABLE tasks ADD COLUMN state_reason TEXT;
ALTER TABLE tasks ADD COLUMN work_id TEXT;
ALTER TABLE tasks ADD COLUMN startable INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tasks ADD COLUMN state_at BIGINT NOT NULL DEFAULT 0;
CREATE INDEX tasks_state ON tasks(project_id, state, rank) WHERE stage = 'open';
CREATE INDEX jobs_task_changed ON jobs(updated_at, task_id) WHERE task_id IS NOT NULL;
CREATE INDEX audit_landings ON audit(target)
  WHERE action IN ('merge.landed','merge.landed-equivalent');
UPDATE tasks SET
  state = CASE stage WHEN 'done' THEN 'done' WHEN 'dropped' THEN 'left-out' ELSE 'todo' END,
  startable = CASE WHEN stage = 'open' AND person_id IS NULL THEN 1 ELSE 0 END;
UPDATE tasks SET state = 'needs-you', startable = 0
WHERE stage = 'open' AND (job_id IS NOT NULL OR id IN
  (SELECT task_id FROM jobs WHERE task_linked = 1 AND task_id IS NOT NULL));
`);
