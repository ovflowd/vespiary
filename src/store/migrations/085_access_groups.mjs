import { dialects } from './dialect.mjs';

// The groups owners make, and which ones a person is in. No row changes: until
// an owner saves somebody, `member_of` stays null and their roles and own
// permissions count. A version before groups ignores both.
export const id = '085_access_groups';
/** Its number in builds of the 0.2.0 branch. */
export const developmentId = '081_access_groups';

export const { sqlite, postgres } = dialects(`
CREATE TABLE access_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  permissions {{JSON}} NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
ALTER TABLE people ADD COLUMN member_of {{JSON}};
`);
