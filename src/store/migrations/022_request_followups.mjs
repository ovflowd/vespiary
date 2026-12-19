export const id = '022_request_followups';
export const sqlite = `
ALTER TABLE requests ADD COLUMN parent_request_id TEXT REFERENCES requests(id) ON DELETE SET NULL;
ALTER TABLE replies ADD COLUMN platform_message_id TEXT;
CREATE INDEX replies_platform_message ON replies(platform_message_id) WHERE platform_message_id IS NOT NULL;
`;
export const postgres = sqlite;
