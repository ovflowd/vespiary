import { dialects } from './dialect.mjs';

export const id = '105_check_history_stopped';

// Work that did not land is read by project and by job. A run has up to 20 rows
// of tests, so only the row of its step is in here: it leads to the others.
export const { sqlite, postgres } = dialects(`
CREATE INDEX check_history_stopped ON check_history(project_id, job_id) WHERE test = '' AND landed = 0;
`);
