export const id = '061_followup_actions';
export const sqlite = `
ALTER TABLE review_followups ADD COLUMN dismissed_by TEXT;
ALTER TABLE review_followups ADD COLUMN dismissal_reason TEXT;
ALTER TABLE review_followups ADD COLUMN job_id TEXT;
`;
export const postgres = sqlite;
