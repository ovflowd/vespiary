import { dialects } from './dialect.mjs';

export const id = '106_encrypted_chats';

// A migration gets no master key, so it only adds the columns: the daemon seals
// new text as it is written, and old rows keep theirs.
export const { sqlite, postgres } = dialects(`
ALTER TABLE requests ADD COLUMN text_sealed TEXT;
ALTER TABLE replies ADD COLUMN text_sealed TEXT;
ALTER TABLE web_chat_messages ADD COLUMN text_sealed TEXT;
ALTER TABLE web_chat_conversations ADD COLUMN title_sealed TEXT;
ALTER TABLE web_chat_uploads ADD COLUMN original_sealed TEXT;
`);
