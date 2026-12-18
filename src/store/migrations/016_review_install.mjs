export const id = '016_review_install';
export const sqlite =
  'ALTER TABLE projects ADD COLUMN review_install INTEGER NOT NULL DEFAULT 0';
export const postgres = sqlite;
