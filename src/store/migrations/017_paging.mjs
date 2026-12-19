export const id = '017_paging';
export const sqlite = `
CREATE INDEX approvals_expiry_page ON approvals (state, expires_at, id);
CREATE INDEX writes_project_page ON source_writes (project_id, id);
CREATE INDEX jobs_project_page ON jobs (project_id, id);
`;
export const postgres = sqlite;
