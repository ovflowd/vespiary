import { dialects } from './dialect.mjs';

// A new installation lets the merge queue repair failed checks, twice. One that
// holds anything, saved settings included, keeps what it has. The row is of
// version 0, which counts as never written.
export const id = '108_new_install_gate_repair';

export const { sqlite, postgres } = dialects(`
INSERT INTO settings (key, value, version, updated_at)
SELECT 'mergeQueue', '{"gateRepairAttempts":2}', 0, 0
WHERE NOT EXISTS (SELECT 1 FROM people)
  AND NOT EXISTS (SELECT 1 FROM projects)
  AND NOT EXISTS (SELECT 1 FROM jobs)
  AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'mergeQueue' OR version > 0);
`);
