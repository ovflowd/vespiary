export const id = '053_review_series';

/**
 * A standalone rerun has no checkout parent. Retain its review lineage even
 * on queues created before the dedicated column existed.
 * @param {string} rerunOf - Dialect-specific extraction of the source job ID
 * @returns {string}
 * The schema update and backfill for standalone rerun lineage.
 */
const series = rerunOf => `
ALTER TABLE jobs ADD COLUMN review_series_id TEXT;
CREATE INDEX jobs_review_series ON jobs (review_series_id);

UPDATE jobs AS rerun SET review_series_id = source.id
 FROM jobs AS source
 WHERE rerun.kind = 'review' AND rerun.parent_id IS NULL
   AND source.id = ${rerunOf} AND source.id < rerun.id
   AND source.project_id = rerun.project_id AND source.kind = 'review';
`;

export const sqlite = series(
  "CASE WHEN json_valid(rerun.metadata) THEN json_extract(rerun.metadata, '$.rerunOf') END"
);
export const postgres = series("rerun.metadata->>'rerunOf'");
