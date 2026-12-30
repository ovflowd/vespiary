import { dialects } from './dialect.mjs';

export const id = '089_first_fix';

export const { sqlite, postgres } = dialects(`
ALTER TABLE usage ADD COLUMN fix_target TEXT;
ALTER TABLE usage ADD COLUMN fix_passed INTEGER;
ALTER TABLE usage ADD COLUMN fix_ms BIGINT;
`);
