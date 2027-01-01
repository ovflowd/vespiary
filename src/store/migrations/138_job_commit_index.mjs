import { dialects } from './dialect.mjs';

export const id = '138_job_commit_index';

// A lease looks up who wrote a commit, inside its write transaction.
export const { sqlite, postgres } = dialects(`
CREATE INDEX jobs_commit ON jobs (project_id, (metadata ->> 'commit'), state, id) WHERE mode = 'rw';
`);
