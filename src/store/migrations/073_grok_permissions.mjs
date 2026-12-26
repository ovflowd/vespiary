import { grokExtraArgs } from '#config/grok-args.mjs';

/** @import { Queryable } from '../types.d.ts' */

export const id = '073_grok_permissions';
export const sqlite = '';
export const postgres = '';

/**
 * Remove legacy blanket approvals before the stricter settings schema loads.
 * @param {Queryable} db - Migration transaction
 */
export async function backfill(db) {
  const row = await db.get(
    "SELECT value FROM settings WHERE key = 'providers'"
  );
  let providers = row?.value;
  if (typeof providers === 'string') {
    try {
      providers = JSON.parse(providers);
    } catch {
      // Leave unreadable settings intact for the settings reader's fallback.
      return;
    }
  }
  const args = providers?.grok?.extraArgs;
  if (!Array.isArray(args)) {
    return;
  }
  const kept = grokExtraArgs(args);
  if (kept.length !== args.length) {
    providers.grok.extraArgs = kept;
    await db.run(
      "UPDATE settings SET value = ?, version = version + 1 WHERE key = 'providers'",
      [JSON.stringify(providers)]
    );
  }
}
