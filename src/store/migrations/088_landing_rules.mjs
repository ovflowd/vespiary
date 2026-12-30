import { dialects } from './dialect.mjs';

// An installation that already holds something keeps the strict default of the
// landing approval rule. Only an empty one gets the default of a new one, in a
// row of version 0, which counts as never written.
export const id = '088_landing_rules';
/** Its number in builds of the 0.2.0 branch. */
export const developmentId = '084_landing_rules';

export const { sqlite, postgres } = dialects(`
INSERT INTO settings (key, value, version, updated_at)
SELECT 'landing', '{"minApprovals":1,"countOwnApprovals":true}', 0, 0
WHERE NOT EXISTS (SELECT 1 FROM people)
  AND NOT EXISTS (SELECT 1 FROM projects)
  AND NOT EXISTS (SELECT 1 FROM jobs);
`);
