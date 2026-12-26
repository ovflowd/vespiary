export const id = '041_review_cutoff';

/** Recover the loop transition time when the job has since been annotated.
 * @param {string} status - Dialect-specific audit data field
 * @returns {string} The schema update and backfill for the review cutoff.
 */
const schema = status => `
ALTER TABLE jobs ADD COLUMN review_cutoff_at BIGINT;

UPDATE jobs
SET review_cutoff_at=COALESCE(
  (SELECT MAX(at) FROM audit WHERE target=jobs.id
    AND action='review.transition' AND ${status}=jobs.review_status),
  (SELECT MAX(at) FROM events WHERE subject_kind='job' AND subject_id=jobs.id
    AND type='job.review' AND ${status}=jobs.review_status),
  updated_at
)
WHERE review_status IN ('stopped','blocked','superseded');
`;

export const sqlite = schema("json_extract(data, '$.status')");
export const postgres = schema("data->>'status'");
