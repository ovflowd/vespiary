export const id = '069_pending_deliveries';
export const previousId = '045_pending_deliveries';

export const sqlite =
  'ALTER TABLE issue_deliveries ADD COLUMN pending INTEGER NOT NULL DEFAULT 0';
export const postgres = sqlite;
