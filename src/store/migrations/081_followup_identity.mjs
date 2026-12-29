export const id = '081_followup_identity';

/** @param {string} finding - Finding payload as JSON
 * @returns {string} The migration for this driver's JSON syntax */
const migration = finding => `
ALTER TABLE review_followups ADD COLUMN review_outcomes TEXT NOT NULL DEFAULT '{}';
ALTER TABLE jobs ADD COLUMN followup_fix INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN followup_wait_for TEXT;
CREATE TABLE review_followup_aliases (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  followup_id TEXT NOT NULL REFERENCES review_followups(id) ON DELETE CASCADE,
  PRIMARY KEY (project_id, fingerprint)
);
INSERT INTO review_followup_aliases (project_id, fingerprint, followup_id)
SELECT project_id, ${finding}->>'id', id FROM review_followups f
WHERE duplicate=0 AND ${finding}->>'id' <> fingerprint
AND NOT EXISTS (SELECT 1 FROM review_followups other
  WHERE other.project_id=f.project_id AND other.fingerprint=(${finding}->>'id') AND other.duplicate=0)
ORDER BY seen_at DESC, id
ON CONFLICT DO NOTHING;
UPDATE jobs SET followup_fix=1
WHERE id IN (SELECT target FROM audit WHERE action='followup.queue');
UPDATE jobs AS j SET
  followup_wait_for=COALESCE(p.review_root, p.id),
  available_at=8640000000000000
FROM jobs p, job_relations r
WHERE j.state IN ('queued','parked') AND j.attempts=0 AND j.followup_fix=1
AND p.id=j.parent_id AND p.project_id=j.project_id
AND r.job_id=j.id AND r.related_id=p.id AND r.relation='dependsOn';
`;

export const sqlite = migration('f.finding');
export const postgres = migration('CAST(f.finding AS json)');
