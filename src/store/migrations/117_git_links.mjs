import { dialects } from './dialect.mjs';

export const id = '117_git_links';

// The account a person signed in to at a Git host, by the number the host gave
// it: a login can be renamed and taken by somebody else. The number means
// something only on the server that gave it, so its API address is kept too.
// No credential is kept.
export const { sqlite, postgres } = dialects(`
CREATE TABLE git_links (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  host TEXT NOT NULL,
  host_type TEXT NOT NULL,
  host_account_id TEXT NOT NULL,
  server TEXT NOT NULL,
  login TEXT NOT NULL,
  linked_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX git_links_account ON git_links(host, host_account_id);
CREATE INDEX git_links_person ON git_links(person_id);
`);
