/** @import { Queryable } from '../types.d.ts' */

export const id = '033_typed_requests';
export const replaces = '032_typed_requests';

export const sqlite = `
ALTER TABLE requests ADD COLUMN kind TEXT NOT NULL DEFAULT 'question'
 CHECK (kind IN ('question','blocker','approval','info'));
ALTER TABLE requests ADD COLUMN job_id TEXT;
ALTER TABLE requests ADD COLUMN approval_ref TEXT;
ALTER TABLE requests ADD COLUMN close_reason TEXT;
ALTER TABLE requests ADD COLUMN stale_at BIGINT;
CREATE INDEX requests_job ON requests(job_id, status);
CREATE UNIQUE INDEX requests_approval ON requests(approval_ref);
`;
export const postgres = sqlite;

/** Recover the executor label only for housekeeping after token pruning.
 * @param {Queryable} db - Migration transaction
 */
export const backfill = async db => {
  const rows = await db.all(
    `SELECT r.id, r.from_label, t.id AS token_id, t.scope, t.role
     FROM requests r LEFT JOIN api_tokens t ON 'token:' || t.id = r.account_ref
     WHERE r.source IN ('mcp','cli') AND r.status = 'open' AND r.job_id IS NULL
       AND r.account_ref LIKE 'token:%'`
  );
  for (const row of rows) {
    const job = row.token_id
      ? row.role === 'agent' && /^job:(j_\w+)$/.exec(row.scope)?.[1]
      : /(?:^| via )token:job (j_\w+)$/.exec(row.from_label)?.[1];
    if (job) {
      await db.run(
        'UPDATE requests SET job_id = ? WHERE id = ? AND EXISTS (SELECT 1 FROM jobs WHERE id = ?)',
        [job, row.id, job]
      );
    }
  }
};
