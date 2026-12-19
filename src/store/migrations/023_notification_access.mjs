import { dialects } from './dialect.mjs';

export const id = '023_notification_access';

export const { sqlite, postgres } = dialects(`
ALTER TABLE approvals ADD COLUMN requester_id TEXT;
ALTER TABLE api_tokens ADD COLUMN owner_id TEXT;
ALTER TABLE web_chat_messages ADD COLUMN approval_id TEXT;
ALTER TABLE web_chat_messages ADD COLUMN project_id TEXT;
ALTER TABLE web_chat_messages ADD COLUMN owner_only INTEGER NOT NULL DEFAULT 0;
UPDATE web_chat_messages SET owner_only = 1 WHERE direction = 'out' AND request_id IS NULL;
UPDATE web_chat_messages SET text = '' WHERE kind = 'approval';
UPDATE events SET data = '{}' WHERE type = 'messaging.notify';
UPDATE audit SET data = '{}' WHERE action = 'messaging.notify';
`);
