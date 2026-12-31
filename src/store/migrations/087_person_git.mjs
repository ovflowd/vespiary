import { dialects } from './dialect.mjs';

// People's own Git accounts and commit profiles. Without a person, a row is
// Vespiary's, as every row was. A person's never sets `is_default` or `hosts`:
// 0.3 picks the account and profile of every project by those. `emails` are
// the addresses the host confirmed. `created_by` is who made a sign-in link: a
// person, or `cli` for the command on the server.
export const id = '087_person_git';
/** Its number in builds of the 0.2.0 branch. */
export const developmentId = '083_person_git';

export const { sqlite, postgres } = dialects(`
ALTER TABLE git_accounts ADD COLUMN person_id TEXT;
ALTER TABLE git_accounts ADD COLUMN person_default INTEGER NOT NULL DEFAULT 0;
ALTER TABLE git_accounts ADD COLUMN emails {{JSON}};
ALTER TABLE git_profiles ADD COLUMN person_id TEXT;
ALTER TABLE git_profiles ADD COLUMN person_default INTEGER NOT NULL DEFAULT 0;
ALTER TABLE registration_invites ADD COLUMN created_by TEXT;
`);
