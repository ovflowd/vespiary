import { dialects } from './dialect.mjs';

export const id = '074_memory_versions';
export const { sqlite, postgres } = dialects(`
ALTER TABLE memories ADD COLUMN reviewer_id TEXT REFERENCES people(id) ON DELETE CASCADE;
CREATE TABLE memory_versions (
  id {{SERIAL}},
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  nonce {{BLOB}} NOT NULL,
  ciphertext {{BLOB}} NOT NULL,
  tag {{BLOB}} NOT NULL,
  actor TEXT NOT NULL,
  replaced_at BIGINT NOT NULL
);
CREATE INDEX memory_versions_memory ON memory_versions(memory_id, id);
`);
