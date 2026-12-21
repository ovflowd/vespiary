export const id = '034_request_principal';
export const replaces = '033_request_principal';

// MCP callers can choose account_ref. Only recover authenticated identities.
export const sqlite = `
ALTER TABLE requests ADD COLUMN requester_id TEXT;
ALTER TABLE approvals ADD COLUMN escalated_by TEXT;
UPDATE requests SET requester_id = COALESCE(person_id, CASE
  WHEN source = 'cli' AND account_ref = 'cli' THEN 'cli'
  WHEN source = 'cli' AND account_ref LIKE 'token:%' THEN substr(account_ref, 7)
END);
UPDATE approvals SET escalated_by = requester_id,
  requester_id = (SELECT r.requester_id FROM requests r WHERE r.approval_ref = approvals.ref)
WHERE state = 'pending' AND kind = 'request' AND EXISTS (
  SELECT 1 FROM requests r WHERE r.approval_ref = approvals.ref
    AND r.requester_id <> approvals.requester_id
);
`;
export const postgres = sqlite;
