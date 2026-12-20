export const id = '042_personal_context_owners';

// Keep the original first disclosure, including unknown-owner markers from 037.
export const sqlite = `
CREATE TABLE personal_context_owners (
 job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
 person_id TEXT NOT NULL,
 first_seen BIGINT NOT NULL,
 PRIMARY KEY (job_id, person_id)
);
INSERT INTO personal_context_owners SELECT job_id, person_id, first_seen FROM job_personal_context;
DROP TABLE job_personal_context;
ALTER TABLE personal_context_owners RENAME TO job_personal_context;
`;

export const postgres = `
ALTER TABLE job_personal_context DROP CONSTRAINT job_personal_context_pkey,
 ADD PRIMARY KEY (job_id, person_id);
`;
