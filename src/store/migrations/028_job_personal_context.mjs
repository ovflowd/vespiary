export const id = '028_job_personal_context';
const schema = `
CREATE TABLE job_personal_context (
 job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
 person_id TEXT NOT NULL,
 first_seen BIGINT NOT NULL
);
WITH RECURSIVE seen(job_id,person_id,first_seen) AS (
 SELECT j.id,m.person_id,j.created_at FROM memory_jobs u
 JOIN jobs j ON j.id=u.job_id JOIN memories m ON m.id=u.memory_id
 WHERE m.scope='person'
 UNION
 SELECT j.id,s.person_id,j.created_at FROM jobs j JOIN seen s ON j.parent_id=s.job_id
)
INSERT INTO job_personal_context SELECT * FROM seen WHERE true ON CONFLICT DO NOTHING;
`;
export const sqlite = `${schema}
UPDATE settings SET value=json_remove(value,'$.memoryAutoProject','$.memoryAutoShared','$.memoryAutoPerson') WHERE key='swarm';
`;
export const postgres = `${schema}
UPDATE settings SET value=value-'memoryAutoProject'-'memoryAutoShared'-'memoryAutoPerson' WHERE key='swarm';
`;
