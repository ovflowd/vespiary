import { dialects } from './dialect.mjs';

export const id = '070_git_host_grants';
export const previousId = '044_git_host_grants';
export const developmentId = '032_git_host_grants';

export const { sqlite, postgres } = dialects(`
ALTER TABLE git_accounts ADD COLUMN connection {{JSON}};
ALTER TABLE git_accounts ADD COLUMN connection_revision INTEGER NOT NULL DEFAULT 0;
`);
