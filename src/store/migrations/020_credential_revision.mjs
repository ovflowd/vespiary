import { dialects } from './dialect.mjs';

export const id = '020_credential_revision';

export const { sqlite, postgres } = dialects(`
ALTER TABLE accounts ADD COLUMN credential_revision INTEGER NOT NULL DEFAULT 0;
`);
