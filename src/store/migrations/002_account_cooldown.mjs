import { dialects } from './dialect.mjs';

// A usage limit rules an account out until its reset, which can be days away;
// a short rate limit keeps the fixed cooldown after `last_error_at`.
export const id = '002_account_cooldown';

export const { sqlite, postgres } = dialects(`
ALTER TABLE accounts ADD COLUMN cooldown_until BIGINT;
`);
