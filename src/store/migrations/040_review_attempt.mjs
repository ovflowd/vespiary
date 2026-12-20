export const previousId = '031_review_attempt';
export const developmentId = '033_review_attempt';
export const id = '040_review_attempt';
export const sqlite =
  'ALTER TABLE jobs ADD COLUMN review_attempt BIGINT NOT NULL DEFAULT 0;';
export const postgres = sqlite;
