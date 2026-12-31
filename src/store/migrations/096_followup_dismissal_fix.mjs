export const id = '096_followup_dismissal_fix';

// Older dismissals have no reliable attribution to a specific landing.
export const sqlite =
  'ALTER TABLE review_followups ADD COLUMN dismissal_fix TEXT;';
export const postgres = sqlite;
