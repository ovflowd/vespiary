import { dialects } from './dialect.mjs';

export const id = '121_project_git_accounts';

// A token entered on a project is an account that names that project, which is
// what keeps it from every other use. A project can also name the account its
// GitHub Projects are read with.
export const { sqlite, postgres } = dialects(`
ALTER TABLE git_accounts ADD COLUMN project_id TEXT;
ALTER TABLE git_mappings ADD COLUMN projects_account_id TEXT;
`);
