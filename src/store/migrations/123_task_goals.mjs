import { dialects } from './dialect.mjs';

export const id = '123_task_goals';

// A goal is a table of its own, so that a version from before it never takes
// one for a task and starts it. `vouched` is a digest of the words of a task
// that whoever started its goal, or may steer there, saw: Vespiary starts no
// task whose words changed some other way. `issue_seen` is the issue link of a
// task that the starter saw or set, and only a job for that link gets their
// right to comment on the issue and close it.
export const { sqlite, postgres } = dialects(`
CREATE TABLE task_goals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'draft',
  reason TEXT,
  writers {{JSON}} NOT NULL,
  task_count INTEGER NOT NULL DEFAULT 0,
  started_by TEXT,
  started_token TEXT,
  started_at BIGINT,
  created_by TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX task_goals_project ON task_goals(project_id, stage);
ALTER TABLE tasks ADD COLUMN goal_id TEXT REFERENCES task_goals(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN needs {{JSON}};
ALTER TABLE tasks ADD COLUMN tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN vouched TEXT;
ALTER TABLE tasks ADD COLUMN issue_seen TEXT;
CREATE INDEX tasks_goal ON tasks(goal_id, rank) WHERE goal_id IS NOT NULL;
`);
