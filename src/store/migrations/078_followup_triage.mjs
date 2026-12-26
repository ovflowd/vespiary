/** @import { Queryable } from '../types.d.ts' */

export const id = '078_followup_triage';

const kept = [
  'id',
  'project_id',
  'work_id',
  'review_id',
  'head',
  'source_digest',
  'fingerprint',
  'finding',
  'reason',
  'dismissed_at',
  'dismissed_by',
  'dismissal_reason',
  'job_id',
  'issue_url',
  'export_started_at',
  'private_context',
].join(', ');

// SQLite cannot drop the old UNIQUE (work_id, fingerprint) in place, and one
// record per place now follows its newest report from one work item to another.
// `checked_at = 0` marks a record the daemon has not judged yet.
const table = `
CREATE TABLE review_followups_next (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  work_id TEXT NOT NULL,
  review_id TEXT NOT NULL,
  head TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  finding TEXT NOT NULL,
  reason TEXT NOT NULL,
  dismissed_at BIGINT,
  dismissed_by TEXT,
  dismissal_reason TEXT,
  job_id TEXT,
  issue_url TEXT,
  export_started_at BIGINT,
  private_context INTEGER NOT NULL,
  created_at BIGINT NOT NULL,
  seen_at BIGINT NOT NULL,
  reports INTEGER NOT NULL DEFAULT 1,
  works TEXT NOT NULL,
  duplicate INTEGER NOT NULL DEFAULT 0,
  landed INTEGER NOT NULL DEFAULT 0,
  unlanded INTEGER NOT NULL DEFAULT 0,
  question TEXT,
  evidence TEXT,
  tries INTEGER NOT NULL DEFAULT 0,
  checked_at BIGINT NOT NULL DEFAULT 0
);
`;

/** Repeats of a place can differ in severity. The most severe one stays, since
 * the daemon closes minor ones. Among equals an owner's decision outranks a
 * newer report.
 * @param {string} json - The finding as JSON
 * @returns {string}
 * The SQL for merging duplicate follow-ups into one retained record.
 */
const merge = json => `
INSERT INTO review_followups_next (${kept}, created_at, seen_at, reports, works, duplicate)
SELECT ${kept},
  CASE WHEN place = 1 THEN oldest ELSE created_at END,
  CASE WHEN place = 1 THEN newest ELSE created_at END,
  CASE WHEN place = 1 THEN total ELSE 1 END,
  CASE WHEN place = 1 THEN reporters ELSE work_id END,
  CASE WHEN place = 1 THEN 0 ELSE 1 END
FROM (
  SELECT f.*,
    ROW_NUMBER() OVER (PARTITION BY project_id, fingerprint ORDER BY
      CASE WHEN reason <> 'triaged-release'
          AND (${json}->>'severity' = 'low' OR ${json}->>'reachable' = 'theoretical') THEN 3
        WHEN ${json}->>'severity' = 'critical' THEN 0
        WHEN ${json}->>'severity' = 'high' THEN 1 ELSE 2 END,
      CASE WHEN dismissed_at IS NOT NULL THEN 0 WHEN issue_url IS NOT NULL THEN 1
        WHEN job_id IS NOT NULL THEN 2 ELSE 3 END,
      private_context, created_at DESC, id) AS place,
    COUNT(*) OVER (PARTITION BY project_id, fingerprint) AS total,
    string_agg(work_id, ',') OVER (PARTITION BY project_id, fingerprint) AS reporters,
    MIN(created_at) OVER (PARTITION BY project_id, fingerprint) AS oldest,
    MAX(created_at) OVER (PARTITION BY project_id, fingerprint) AS newest
  FROM review_followups f
) ranked;
`;

const swap = `
DROP TABLE review_followups;
ALTER TABLE review_followups_next RENAME TO review_followups;
CREATE INDEX review_followups_project ON review_followups(project_id, created_at, id);
CREATE UNIQUE INDEX review_followups_place ON review_followups(project_id, fingerprint)
  WHERE duplicate = 0;
CREATE INDEX review_followups_open ON review_followups(checked_at, id)
  WHERE dismissed_at IS NULL OR unlanded = 1;
CREATE INDEX audit_landed ON audit(target) WHERE action = 'merge.landed';
`;
export const sqlite = [table, merge('finding'), swap].join('');
export const postgres = [table, merge('CAST(finding AS json)'), swap].join('');

/**
 * Closes the open repeats of a place, which its one record now counts.
 *
 * @param {Queryable} db - Migration transaction
 * @param {{ now: number }} options - When it runs
 * @returns {Promise<void>}
 */
export async function backfill(db, { now }) {
  await db.run(
    `UPDATE review_followups SET dismissed_at = ?, dismissed_by = 'vespiary',
       dismissal_reason = 'Reported more than once'
     WHERE duplicate = 1 AND dismissed_at IS NULL AND issue_url IS NULL
       AND job_id IS NULL`,
    [now]
  );
}
