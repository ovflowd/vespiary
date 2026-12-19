import { dialects } from './dialect.mjs';

export const id = '027_memory_suggestions';
export const { sqlite, postgres } = dialects(`
ALTER TABLE projects ADD COLUMN memory_suggested_at BIGINT;
ALTER TABLE memories ADD COLUMN source_job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL;
`);
