import { dialects } from './dialect.mjs';

export const id = '091_chat_conversations';
/** Its number in builds of the 0.2.0 branch. */
export const developmentId = '087_chat_conversations';

export const { sqlite, postgres } = dialects(`
ALTER TABLE web_chat_messages ADD COLUMN conversation_id TEXT NOT NULL DEFAULT 'main';
ALTER TABLE web_chat_messages ADD COLUMN cleared INTEGER NOT NULL DEFAULT 0;
CREATE INDEX web_chat_thread ON web_chat_messages (person_id, conversation_id, id);
CREATE INDEX web_chat_request ON web_chat_messages (person_id, request_id);
CREATE TABLE web_chat_conversations (
  person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  read_id BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (person_id, id)
);
`);
