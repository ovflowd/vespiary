export const id = '067_job_relations';

/**
 * @param {boolean} pg - Use PostgreSQL JSON extraction.
 * @returns {string}
 * The dialect-specific schema for job relations and detached stacks.
 */
function schema(pg) {
  const meta = pg
    ? 'j.metadata::jsonb'
    : "CASE WHEN json_valid(j.metadata) THEN j.metadata ELSE '{}' END";
  // The cross join keeps the order of the tables: SQLite would rather pair
  // every job with all jobs of its project.
  return `
ALTER TABLE jobs ADD COLUMN stack_detached INTEGER NOT NULL DEFAULT 0;
CREATE TABLE job_relations (
 job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
 related_id TEXT NOT NULL,
 relation TEXT NOT NULL,
 created_by TEXT NOT NULL,
 reason TEXT NOT NULL,
 created_at BIGINT NOT NULL,
 PRIMARY KEY(job_id,related_id,relation),
 CHECK(job_id <> related_id)
);
CREATE INDEX job_related ON job_relations(related_id,relation,created_at);
CREATE INDEX job_relation_time ON job_relations(relation,created_at);
WITH legacy AS (
 SELECT j.*, (${meta}) ->> 'fixOf' AS fix_id, (${meta}) ->> 'rerunOf' AS rerun_id, (${meta}) ->> 'retryOf' AS retry_id FROM jobs j
), links AS (
 SELECT id,project_id,created_by,created_at,COALESCE(fix_id,parent_id) AS target,
 CASE WHEN kind='review' THEN 'reviewOf' WHEN fix_id IS NOT NULL THEN 'fixOf' ELSE 'parent' END AS kind FROM legacy
 UNION ALL SELECT id,project_id,created_by,created_at,rerun_id,'rerunOf' FROM legacy
 UNION ALL SELECT id,project_id,created_by,created_at,retry_id,'retryOf' FROM legacy
)
INSERT INTO job_relations SELECT l.id,p.id,l.kind,l.created_by,'Imported lineage',l.created_at FROM links l
CROSS JOIN jobs p WHERE p.id=l.target AND p.project_id=l.project_id AND p.id<>l.id;
`;
}
export const sqlite = schema(false);
export const postgres = schema(true);
