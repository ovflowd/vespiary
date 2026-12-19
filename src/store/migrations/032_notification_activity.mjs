export const id = '032_notification_activity';

// Keep the original transcript and chat read cursor intact. Notification
// reads belong to this delivery, even for people who never opened the bell.
const titles = [
  'progress',
  'queue progress',
  'job done',
  'usage',
  'usage notes',
  'alert: orchestrator.stale',
  'alert: orchestrator.recovered',
  'alert: orchestrator.usage_limited',
  'alert: orchestrator.usage_restored',
];
const progress = titles
  .map(title => `lower(ltrim(text, '📊ℹ️⚠✅ ')) LIKE '**${title}**%'`)
  .join(' OR ');

export const sqlite = `
ALTER TABLE web_chat_messages ADD COLUMN notification_kind TEXT;
ALTER TABLE web_chat_messages ADD COLUMN notification_read INTEGER NOT NULL DEFAULT 0;
UPDATE web_chat_messages SET notification_kind = 'activity', notification_read = 1
WHERE direction = 'out' AND COALESCE(request_id, '') = '' AND (
  kind = 'progress' OR (kind IN ('notice', 'text') AND (${progress}))
);
CREATE INDEX web_chat_notifications ON web_chat_messages (person_id, notification_kind, id);
`;
export const postgres = sqlite;
