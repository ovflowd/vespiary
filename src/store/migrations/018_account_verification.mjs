import { dialects } from './dialect.mjs';

export const id = '018_account_verification';

export const { sqlite, postgres } = dialects(`
ALTER TABLE accounts ADD COLUMN last_verified_at BIGINT;
`);
