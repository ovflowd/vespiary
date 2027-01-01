export const id = '114_linked_job_statistics';

// The tasks read the jobs that name an issue, few of all jobs or none.
// PostgreSQL guesses that a third of them do and walks every job by its id
// instead of using `jobs_linked`; with statistics of that expression it knows.
// ANALYZE now, as autovacuum would only come after many changes. SQLite uses
// the index as it is.
export const sqlite = '';

export const postgres = `
CREATE STATISTICS jobs_linked_issues ON (jsonb_array_length(issue_links -> 'issues')) FROM jobs;
ANALYZE jobs;
`;
