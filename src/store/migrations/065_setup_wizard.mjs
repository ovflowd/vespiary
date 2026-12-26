/** @import { Queryable } from '../types.d.ts' */

export const id = '065_setup_wizard';
export const sqlite = `
ALTER TABLE setup_state ADD COLUMN wizard_step TEXT;
ALTER TABLE setup_state ADD COLUMN wizard_skipped TEXT NOT NULL DEFAULT '[]';
ALTER TABLE setup_state ADD COLUMN wizard_completed_at BIGINT;
ALTER TABLE setup_state ADD COLUMN wizard_completed_by TEXT;
`;
export const postgres = sqlite;

/** Existing installations have already had their first run.
 * @param {Queryable} db - Migration transaction
 */
export async function backfill(db) {
  await db.run(
    "UPDATE setup_state SET wizard_completed_at = ?, wizard_completed_by = 'upgrade'",
    [Date.now()]
  );
}
