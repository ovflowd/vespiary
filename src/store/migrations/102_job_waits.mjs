import { dialects } from './dialect.mjs';

export const id = '102_job_waits';

// How each answer was given, and which requests Vespiary worded itself. An
// older member writes neither. `job_waits` is what somebody else must still
// answer before a job runs.
const schema = dialects(`
ALTER TABLE approvals ADD COLUMN answered {{JSON}};
ALTER TABLE approvals ADD COLUMN server_filed INTEGER NOT NULL DEFAULT 0;
CREATE TABLE job_waits (
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  done_at BIGINT,
  done_by TEXT,
  PRIMARY KEY (job_id, kind, ref)
);
CREATE INDEX job_waits_open ON job_waits (job_id) WHERE done_at IS NULL;
`);

// The holds of remote runners that are still open. A row with broken JSON must
// not keep the daemon from starting.
export const sqlite = `${schema.sqlite}
INSERT INTO job_waits (job_id, kind, ref, created_at)
SELECT id, 'runner', json_extract(metadata, '$.runnerHold.approvalId'), updated_at FROM jobs
 WHERE CASE WHEN json_valid(metadata) THEN
   COALESCE(json_extract(metadata, '$.runnerHold.approvalId'), '') <> ''
   AND COALESCE(json_extract(metadata, '$.runnerHold.released'), 0) = 0 END;
`;

export const postgres = `${schema.postgres}
INSERT INTO job_waits (job_id, kind, ref, created_at)
SELECT id, 'runner', metadata -> 'runnerHold' ->> 'approvalId', updated_at FROM jobs
 WHERE COALESCE(metadata -> 'runnerHold' ->> 'approvalId', '') <> ''
   AND COALESCE(metadata -> 'runnerHold' ->> 'released', 'false') <> 'true';
`;
