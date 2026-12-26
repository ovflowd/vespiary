import { ID_PREFIX } from '#core/constants.mjs';
import { newId } from '#core/ids.mjs';

/** @import { MigrationContext, Queryable } from '../types.d.ts' */

export const id = '036_legacy_request_approvals';
export const sqlite = '';
export const postgres = '';

/** Recover verified identities and retire approvals that lack a verified requester.
 * @param {Queryable} db - Migration transaction
 * @param {MigrationContext} context - Dialect and time
 */
export const backfill = async (db, { driver, now }) => {
  const postedKind =
    driver === 'postgres' ? "e.data->>'kind'" : "json_extract(e.data,'$.kind')";
  // The original posted event distinguishes a direct approval, which saved the
  // requester's principal, from an escalation, which saved the escalator's.
  // Local MCP has a fixed authenticated actor. Labels on bearer tokens are
  // ambiguous, and their account references could be chosen by the caller.
  const rows = await db.all(
    `SELECT r.id, r.status, a.ref, a.requester_id,
       EXISTS (SELECT 1 FROM events e WHERE e.subject_kind = 'request'
         AND e.subject_id = r.id AND e.type = 'request.posted'
         AND ${postedKind} = 'approval') AS direct,
       EXISTS (SELECT 1 FROM audit l WHERE l.target = r.id AND l.action = 'request.post'
         AND l.via = 'mcp' AND l.actor = 'cli:mcp') AS local
     FROM requests r JOIN approvals a ON a.ref = r.approval_ref
     WHERE a.state = 'pending' AND a.kind = 'request' AND r.requester_id IS NULL`
  );
  for (const row of rows) {
    const socketPrincipal = row.local ? 'cli' : null;
    const principal = row.direct ? row.requester_id : socketPrincipal;
    if (principal) {
      await db.run('UPDATE requests SET requester_id = ? WHERE id = ?', [
        principal,
        row.id,
      ]);
      if (!row.direct) {
        await db.run(
          'UPDATE approvals SET escalated_by = requester_id, requester_id = ? WHERE ref = ?',
          [principal, row.ref]
        );
      }
      continue;
    }
    await db.run(
      "UPDATE approvals SET state = 'cancelled', decided_by = 'Vespiary', decided_at = ? WHERE ref = ?",
      [now, row.ref]
    );
    if (row.status === 'open') {
      await db.run(
        `UPDATE requests SET status = 'closed', waiting_on = 'none', answered_revision = revision,
           close_reason = 'cancelled', closed_by = 'Vespiary', closed_at = ?, updated_at = ?
         WHERE id = ?`,
        [now, now, row.id]
      );
      await db.run(
        "INSERT INTO replies (id, request_id, text, by, at) VALUES (?, ?, ?, 'Vespiary', ?)",
        [
          newId(ID_PREFIX.reply),
          row.id,
          `Approval ${row.ref} was cancelled because the original requester could not be verified. Please post a new request.`,
          now,
        ]
      );
    }
  }
};
