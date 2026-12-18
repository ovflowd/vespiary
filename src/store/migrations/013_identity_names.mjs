import { dialects } from './dialect.mjs';

// The names behind a person's chat identities, learned from their messages
// and from the platform's own directory, keyed `platform:id`.
export const id = '013_identity_names';

export const { sqlite, postgres } = dialects(`
ALTER TABLE people ADD COLUMN identity_names {{JSON}} NOT NULL DEFAULT '{}';
`);
