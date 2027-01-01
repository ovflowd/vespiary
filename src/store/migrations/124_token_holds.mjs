import { dialects } from './dialect.mjs';

/** @import { Queryable } from '../types.d.ts' */

export const id = '124_token_holds';

// What the token guard refused, for a person to allow; when each thing was
// last told; and when an address was allowed, which ends a hold for bursts
// that began before.
export const { sqlite, postgres } = dialects(`
CREATE TABLE token_holds (
  token_id TEXT NOT NULL,
  address TEXT NOT NULL,
  line TEXT NOT NULL,
  rule TEXT NOT NULL,
  client TEXT NOT NULL,
  tried TEXT NOT NULL,
  at BIGINT NOT NULL,
  PRIMARY KEY (token_id, address, line)
);
CREATE TABLE token_marks (
  token_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  at BIGINT NOT NULL,
  PRIMARY KEY (token_id, reason)
);
ALTER TABLE token_sources ADD COLUMN allowed_at BIGINT;
`);

/**
 * Notes when an instance that has tokens was upgraded: for a while after, an
 * unknown address is only reported, or every script would be held once. A new
 * instance has no token, and no such time.
 *
 * @param {Queryable} db - The open transaction
 * @param {{ now: number }} at - When the migration runs
 * @returns {Promise<void>}
 */
export const backfill = async (db, { now }) => {
  await db.run(
    `INSERT INTO token_marks (token_id, reason, at)
     SELECT '', 'upgraded', CAST(? AS BIGINT)
      WHERE EXISTS (SELECT 1 FROM api_tokens)
        AND NOT EXISTS (SELECT 1 FROM token_marks WHERE token_id = '')`,
    [now]
  );
};
