export const id = '079_approvals_in_dm_notice';
export const sqlite = '';
export const postgres = '';

/** This migration in 0.3.0-rc.5, which did not note what it changed. */
const silent = '079_approvals_in_dm';

/** @import { MigrationContext, Queryable } from '../types.d.ts' */

/**
 * @param {{enabled?:boolean,dm?:boolean}} channel - Chat platform
 * @returns {boolean}
 * Whether the legacy channel configuration could deliver a DM.
 */
const reaches = channel => channel.enabled !== false && channel.dm !== false;

/**
 * Whether 0.3.0-rc.5 turned the setting on. Every save logs the version it
 * stored, and only that release raised the version without logging it.
 * @param {Queryable} db - Migration transaction
 * @param {number} version - The stored version
 * @returns {Promise<boolean>}
 * Whether the settings history contains a gap across the legacy default.
 */
const changedBefore = async (db, version) => {
  const rows = await db.all(
    "SELECT data FROM events WHERE type = 'settings.changed' AND subject_id = 'messaging' ORDER BY id"
  );
  const saved = rows.map(({ data }) =>
    Number((typeof data === 'string' ? JSON.parse(data) : data).version)
  );
  return [...saved, version + 1].some(
    (next, i, versions) => i > 0 && next > versions[i - 1] + 1
  );
};

/**
 * Accept approval answers in private messages, the only place approvals are
 * announced, and note it for the owners. Saving any chat setting stored the
 * old default, so a stored `false` does not say that somebody chose it.
 * @param {Queryable} db - Migration transaction
 * @param {MigrationContext} context - When it runs
 */
export async function backfill(db, { now }) {
  const row = await db.get(
    "SELECT value, version FROM settings WHERE key = 'messaging'"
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
  const off = messaging?.approvals?.inDm === false;
  const earlier = await db.get(
    'SELECT id FROM schema_migrations WHERE id = ?',
    [silent]
  );
  let changed = off && !earlier;
  if (changed) {
    messaging.approvals.inDm = true;
    await db.run(
      "UPDATE settings SET value = ?, version = version + 1 WHERE key = 'messaging'",
      [JSON.stringify(messaging)]
    );
  } else if (earlier && !off) {
    changed = await changedBefore(db, Number(row?.version));
  }
  if (changed && messaging.channels?.some(reaches)) {
    await db.run(
      "INSERT INTO kv(namespace,key,value,updated_at) VALUES ('doctor','approvalsInDm',?,?) ON CONFLICT DO NOTHING",
      [JSON.stringify(now), now]
    );
  }
}
