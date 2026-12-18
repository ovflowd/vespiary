// A profile can name the GitHub user whose public signing keys its check
// reads, for a profile with no account that is that user (none, or an App).
//
// The only warnings a profile check stored before this said that no account
// could tell whose key it is. A noreply email now can, and doctor shows a
// profile nothing can check as info, so they are stale: doctor would keep
// one, with advice that no longer fits, until someone checked again. Without
// them it asks for a check, or shows the info.
export const id = '010_git_profile_github_user';

const COLUMN = 'ALTER TABLE git_profiles ADD COLUMN github_user TEXT;';

export const sqlite = `
${COLUMN}
UPDATE git_profiles SET last_check = NULL
  WHERE CASE WHEN json_valid(last_check) THEN json_extract(last_check, '$.status') END = 'warn';
`;

export const postgres = `
${COLUMN}
UPDATE git_profiles SET last_check = NULL WHERE last_check ->> 'status' = 'warn';
`;
