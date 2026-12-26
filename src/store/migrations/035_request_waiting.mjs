import { initialWaitingOn } from '#core/request-routing.mjs';

/** @import { Queryable } from '../types.d.ts' */

export const id = '035_request_waiting';
export const replaces = '034_request_waiting';

export const sqlite = `
ALTER TABLE requests ADD COLUMN waiting_on TEXT NOT NULL DEFAULT 'agent'
 CHECK (waiting_on IN ('agent','human','none'));
ALTER TABLE requests ADD COLUMN escalation_reason TEXT;
ALTER TABLE requests ADD COLUMN wake_at BIGINT;
UPDATE requests SET waiting_on = CASE
  WHEN status = 'closed' OR answered_revision = revision THEN 'none'
  WHEN kind = 'approval' OR approval_ref IS NOT NULL THEN 'human'
  ELSE 'agent'
END, stale_at = NULL;
CREATE INDEX requests_waiting ON requests(waiting_on, updated_at);
`;
export const postgres = sqlite;

/** Route existing unread questions using the same rules as new ones.
 * @param {Queryable} db - Migration transaction
 */
export const backfill = async db => {
  const rows = await db.all(
    "SELECT id, kind, title, text FROM requests WHERE waiting_on = 'agent'"
  );
  for (const row of rows) {
    if (initialWaitingOn(row.kind, row.text, row.title) === 'human') {
      await db.run("UPDATE requests SET waiting_on = 'human' WHERE id = ?", [
        row.id,
      ]);
    }
  }
};
