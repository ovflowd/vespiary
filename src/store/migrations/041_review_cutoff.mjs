export const id = '041_review_cutoff';

/** Recover the loop transition time when the job has since been annotated.
 * @param {string} status - Dialect-specific audit data field */
const schema = status => `
ALTER TABLE jobs ADD COLUMN review_cutoff_at BIGINT;

WITH last_exit AS (
  SELECT target, MAX(at) AS at FROM audit
  WHERE action='review.transition'
    AND ${status} IN ('stopped','blocked','superseded')
  GROUP BY target
)
UPDATE jobs
SET review_cutoff_at=COALESCE((SELECT at FROM last_exit WHERE target=jobs.id), updated_at)
WHERE review_status IN ('stopped','blocked','superseded');
`;

export const sqlite = schema("json_extract(data, '$.status')");
export const postgres = schema("data->>'status'");
