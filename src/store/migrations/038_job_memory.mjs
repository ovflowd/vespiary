export const id = '038_job_memory';
export const sqlite = `
ALTER TABLE jobs ADD COLUMN memory_estimate BIGINT;
ALTER TABLE jobs ADD COLUMN memory_ceiling BIGINT;
ALTER TABLE jobs ADD COLUMN memory_retry BIGINT;
ALTER TABLE jobs ADD COLUMN memory_peak BIGINT;
ALTER TABLE jobs ADD COLUMN failure_kind TEXT;

CREATE TABLE job_memory_history (
  sample_id TEXT PRIMARY KEY,
  profile TEXT NOT NULL,
  at BIGINT NOT NULL,
  peak BIGINT NOT NULL
);
CREATE INDEX job_memory_recent ON job_memory_history (profile, at DESC, sample_id DESC);
`;
export const postgres = sqlite;
