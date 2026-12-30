import { dialects } from './dialect.mjs';

export const id = '093_first_fix';
/** Its number in builds of the 0.2.0 branch. */
export const developmentId = '089_first_fix';

export const { sqlite, postgres } = dialects(`
ALTER TABLE usage ADD COLUMN fix_target TEXT;
ALTER TABLE usage ADD COLUMN fix_passed INTEGER;
ALTER TABLE usage ADD COLUMN fix_ms BIGINT;
`);
