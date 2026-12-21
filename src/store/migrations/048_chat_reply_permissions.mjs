import { dialects } from './dialect.mjs';

export const id = '048_chat_reply_permissions';

export const { sqlite, postgres } = dialects(
  'ALTER TABLE web_chat_messages ADD COLUMN required_permission TEXT;'
);
