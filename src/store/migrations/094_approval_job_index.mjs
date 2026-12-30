import { dialects } from './dialect.mjs';

// The queue reads the answers of one job in every pass, and approvals are kept.
export const id = '094_approval_job_index';

export const { sqlite, postgres } = dialects(`
CREATE INDEX approvals_job ON approvals (job_id, id);
`);
