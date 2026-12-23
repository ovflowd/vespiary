export const id = '079_approvals_in_dm';
export const sqlite = '';
export const postgres = '';

/**
 * Accept approval answers in private messages, the only place approvals are
 * announced. Saving any chat setting stored the old default, so a stored
 * `false` does not say that somebody chose it.
 * @param {import('../types.d.ts').Queryable} db - Migration transaction
 */
export async function backfill(db) {
  const row = await db.get(
    "SELECT value FROM settings WHERE key = 'messaging'"
  );
  let messaging = row?.value;
  if (typeof messaging === 'string') {
    try {
      messaging = JSON.parse(messaging);
    } catch {
      // Leave unreadable settings intact for the settings reader's fallback.
      return;
    }
  }
  if (messaging?.approvals?.inDm === false) {
    messaging.approvals.inDm = true;
    await db.run(
      "UPDATE settings SET value = ?, version = version + 1 WHERE key = 'messaging'",
      [JSON.stringify(messaging)]
    );
  }
}
