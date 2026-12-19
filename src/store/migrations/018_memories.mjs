import { dialects } from './dialect.mjs';

export const id = '018_memories';
export const { sqlite, postgres } = dialects(`
ALTER TABLE jobs ADD COLUMN requester_id TEXT REFERENCES people(id) ON DELETE SET NULL;
ALTER TABLE api_tokens ADD COLUMN memory_access INTEGER NOT NULL DEFAULT 0;
CREATE TABLE memories (
 id TEXT PRIMARY KEY, scope TEXT NOT NULL,
 project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
 person_id TEXT REFERENCES people(id) ON DELETE CASCADE,
 nonce {{BLOB}} NOT NULL, ciphertext {{BLOB}} NOT NULL, tag {{BLOB}} NOT NULL,
 source TEXT NOT NULL CHECK (source IN ('person','agent','orchestrator','import')),
 author TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active','pending','archived')),
 pinned INTEGER NOT NULL, expires_at BIGINT, created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL, last_used BIGINT,
 CHECK ((scope='shared' AND project_id IS NULL AND person_id IS NULL)
 OR (scope='project' AND project_id IS NOT NULL AND person_id IS NULL)
 OR (scope='person' AND person_id IS NOT NULL AND project_id IS NULL))
);
CREATE INDEX memories_scope ON memories(scope,person_id,project_id,status);
CREATE TABLE memory_jobs (
 job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
 memory_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
 PRIMARY KEY(job_id,memory_id)
);
CREATE INDEX memory_usage ON memory_jobs(memory_id);
`);
