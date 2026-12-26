import { warnSerialQueue } from '#config/sections/merge-queue.mjs';

/** @import { MigrationContext, Queryable } from '../types.d.ts' */

export const id = '018_serial_queue';
export const sqlite = 'SELECT 1;';
export const postgres = sqlite;

/** @param {Queryable} db - Migration transaction
 * @param {MigrationContext} context - Database dialect */
export async function backfill(db, { driver, now }) {
  let changed = false;
  for (const [table, column, path] of [
    ['settings', 'value', ''],
    ['projects', 'provider_overrides', 'mergeQueue.'],
    ['projects', 'provider_overrides', 'land.'],
  ]) {
    const key = `${path}speculativeGroupSize`;
    const jsonPath = `{${key.replace('.', ',')}}`;
    const scope = table === 'settings' ? "key = 'mergeQueue' AND " : '';
    const result = await db.run(
      driver === 'sqlite'
        ? `UPDATE ${table} SET ${column}=json_set(${column}, '$.${key}', 1)
 WHERE ${scope} CASE WHEN json_valid(${column}) THEN json_type(${column}, '$.${key}')='integer' AND json_extract(${column}, '$.${key}') > 1 ELSE 0 END`
        : `UPDATE ${table} SET ${column}=jsonb_set(${column}, '${jsonPath}', '1')
 WHERE ${scope} jsonb_typeof(${column} #> '${jsonPath}')='number' AND (${column} #> '${jsonPath}') > '1'::jsonb`
    );
    changed ||= result.changes > 0;
  }
  if (changed) {
    await db.run(
      "INSERT INTO kv(namespace,key,value,updated_at) VALUES ('doctor','serialQueue','true',?) ON CONFLICT DO NOTHING",
      [now]
    );
    warnSerialQueue();
  }
}
