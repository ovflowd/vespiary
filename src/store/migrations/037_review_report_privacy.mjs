export const id = '037_review_report_privacy';

/**
 * The old reader left no record of which earlier report it used. Even the
 * source job may have been pruned. An empty owner marks unknown provenance and
 * carries the same restrictions as a known personal disclosure.
 * @param {string} rerunOf - Dialect-specific expression for the source of a rerun
 * @returns {string}
 * The dialect-specific SQL that records legacy report provenance.
 */
const backfill = rerunOf => `
WITH RECURSIVE links (source, id) AS MATERIALIZED (
  SELECT parent_id, id FROM jobs WHERE parent_id IS NOT NULL
  UNION ALL
  SELECT ${rerunOf}, id FROM jobs j WHERE ${rerunOf} IS NOT NULL
), affected (id) AS (
  SELECT id FROM jobs
  WHERE kind = 'review' AND mode = 'ro' AND parent_id IS NOT NULL
    AND (state IN ('leased','running','succeeded') OR started_at IS NOT NULL)
  UNION
  SELECT l.id FROM links l JOIN affected a ON l.source = a.id
)
INSERT INTO job_personal_context (job_id, person_id, first_seen)
SELECT j.id, '', j.created_at FROM affected a JOIN jobs j ON j.id = a.id
WHERE true ON CONFLICT DO NOTHING;
`;

export const sqlite = backfill("json_extract(j.metadata, '$.rerunOf')");
export const postgres = backfill("j.metadata->>'rerunOf'");
