export const id = '082_followup_alias_sources';

/** @param {string} finding - Finding payload as JSON
 * @returns {string} Migration for this driver's JSON syntax */
const migration = finding => `
CREATE TABLE review_followup_aliases_next (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_digest TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL,
  followup_id TEXT NOT NULL REFERENCES review_followups(id) ON DELETE CASCADE,
  PRIMARY KEY (project_id, source_digest, fingerprint)
);
-- The current report proves its own source. Older aliases have no such proof.
INSERT INTO review_followup_aliases_next (project_id, source_digest, fingerprint, followup_id)
SELECT a.project_id, f.source_digest, a.fingerprint, a.followup_id
FROM review_followup_aliases a JOIN review_followups f ON f.id=a.followup_id
WHERE a.fingerprint=(${finding}->>'id');
DROP TABLE review_followup_aliases;
ALTER TABLE review_followup_aliases_next RENAME TO review_followup_aliases;
`;

export const sqlite = migration('f.finding');
export const postgres = migration('CAST(f.finding AS json)');
