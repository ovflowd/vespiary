import { dialects } from './dialect.mjs';

export const id = '019_account_failure';

export const { sqlite, postgres } = dialects(`
ALTER TABLE accounts ADD COLUMN last_error_class TEXT;
`);
