import { dialects } from './dialect.mjs';

export const id = '112_converted_tokens';

// An old role token that an owner turned into a person's keeps its secret,
// which is not stored: `plain_digest` says it is still stored as before, until
// it is seen once.
export const { sqlite, postgres } = dialects(`
ALTER TABLE api_tokens ADD COLUMN plain_digest INTEGER NOT NULL DEFAULT 0;
ALTER TABLE api_tokens ADD COLUMN converted_at BIGINT;
`);
