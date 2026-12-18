import { dialects } from './dialect.mjs';

// The dashboard's own chat: one thread per person, its uploads and how far
// they read. Everything goes with the person. Numbered 015 because two
// branches in flight each add a 013; whichever lands last takes the next
// free number.
export const id = '015_web_chat';

export const { sqlite, postgres } = dialects(`
CREATE TABLE web_chat_messages (
  id {{SERIAL}},
  person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  parts {{JSON}} NOT NULL,
  request_id TEXT,
  received_at BIGINT,
  created_at BIGINT NOT NULL
);
CREATE INDEX web_chat_messages_person ON web_chat_messages (person_id, id);
CREATE INDEX web_chat_messages_created ON web_chat_messages (created_at);

CREATE TABLE web_chat_uploads (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  message_id BIGINT,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  mime TEXT NOT NULL,
  size BIGINT NOT NULL,
  original TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  attached_at BIGINT
);
CREATE INDEX web_chat_uploads_person ON web_chat_uploads (person_id, created_at);

CREATE TABLE web_chat_reads (
  person_id TEXT PRIMARY KEY REFERENCES people (id) ON DELETE CASCADE,
  read_id BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
`);
