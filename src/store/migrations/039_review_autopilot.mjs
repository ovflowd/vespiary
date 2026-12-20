export const previousId = '030_review_autopilot';
export const developmentId = '032_review_autopilot';
export const id = '039_review_autopilot';
export const sqlite = `
ALTER TABLE jobs ADD COLUMN review_root TEXT;
ALTER TABLE jobs ADD COLUMN review_status TEXT;
ALTER TABLE jobs ADD COLUMN review_data TEXT;
CREATE INDEX jobs_review_status ON jobs(review_status, id) WHERE review_status IS NOT NULL;
`;
export const postgres = sqlite;
