import { z } from 'zod';

/** @import { Queryable } from '../types.d.ts' */

export const id = '062_install_receipts';
export const sqlite = 'SELECT 1;';
export const postgres = sqlite;

const receipt = z.looseObject({
  kind: z.string().min(1),
  version: z.string().min(1),
  challengeId: z.string().min(1),
  termsAccepted: z.literal(true),
  via: z.enum(['socket', 'web']),
  person: z.string(),
});

/** Older standalone installs consumed an owner challenge but stored the
 * receipt only in audit. Init also needs to read it before migrations run.
 * @param {Queryable} db - Target database
 * @returns {Promise<Map<string, z.infer<typeof receipt> & {at: number}>>}
 * The newest acceptance details keyed by installer scope.
 */
export const historicalReviews = async db => {
  const existing = await db.all(
    "SELECT key FROM kv WHERE namespace = 'integration.terms'"
  );
  const recorded = new Set(existing.map(row => row.key.split(':')[0]));
  const rows = await db.all(
    "SELECT target, at, data FROM audit WHERE action = 'integration.terms' ORDER BY at DESC"
  );
  const reviews = new Map();
  for (const row of rows) {
    if (recorded.has(row.target) || reviews.has(row.target)) {
      continue;
    }
    let data = row.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        continue;
      }
    }
    const result = receipt.safeParse(data);
    if (result.success && result.data.kind === row.target) {
      reviews.set(row.target, { ...result.data, at: Number(row.at) });
    }
  }
  return reviews;
};

/** @param {Queryable} db - Migration transaction */
export async function backfill(db) {
  const reviews = await historicalReviews(db);
  for (const [kind, review] of reviews) {
    await db.run(
      "INSERT INTO kv(namespace,key,value,updated_at) VALUES ('integration.terms',?,?,?) ON CONFLICT DO NOTHING",
      [`${kind}:install`, JSON.stringify(review), review.at]
    );
  }
}
