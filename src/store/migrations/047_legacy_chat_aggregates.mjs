import { dialects } from './dialect.mjs';

export const id = '047_legacy_chat_aggregates';

// Old aggregate replies could count or rank jobs outside their recorded scope.
export const { sqlite, postgres } = dialects(`
ALTER TABLE web_chat_messages ADD COLUMN legacy_aggregate INTEGER NOT NULL DEFAULT 0;
UPDATE web_chat_messages SET legacy_aggregate = 1
WHERE direction = 'out' AND kind = 'text' AND COALESCE(request_id, '') = ''
  AND (text LIKE '🧠 **Orchestrator**%' OR text LIKE '⚙️ **Jobs**%'
    OR text LIKE '**Queue** (%)%' OR text = 'The queue is empty.'
    OR text LIKE '**Running** (%)%**Recently finished**%'
    OR text LIKE 'Moved %%, now #%');
`);
