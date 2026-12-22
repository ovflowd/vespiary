export const id = '072_hot_reads';

// The daemon repeats these reads per alert, merge queue entry and tick, and
// SQLite runs them on the event loop, so none may scan a whole table.
export const sqlite = `
CREATE INDEX jobs_review_root ON jobs(review_root, project_id);
CREATE INDEX jobs_branch ON jobs(project_id, branch);
CREATE INDEX jobs_finished ON jobs(state, finished_at, id);
CREATE INDEX events_type_subject ON events(type, subject_id, id);
`;
export const postgres = sqlite;
