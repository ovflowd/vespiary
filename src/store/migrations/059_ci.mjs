export const id = '059_ci';
export const sqlite = `
CREATE TABLE IF NOT EXISTS ci_results (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sha TEXT NOT NULL,
  source TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (project_id, sha)
);
CREATE TABLE IF NOT EXISTS ci_watch (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  revision TEXT NOT NULL,
  due BIGINT,
  snapshot TEXT NOT NULL,
  PRIMARY KEY (project_id, target)
);
CREATE INDEX IF NOT EXISTS ci_due ON ci_watch(due);
`;
export const postgres = sqlite;
