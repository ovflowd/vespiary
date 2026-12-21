export const id = '066_followup_export';
export const sqlite =
  'ALTER TABLE review_followups ADD COLUMN export_started_at BIGINT;';
export const postgres = sqlite;
