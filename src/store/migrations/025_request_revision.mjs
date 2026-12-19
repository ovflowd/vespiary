// Only pre-migration replies need the legacy timestamp comparison.
export const id = '025_request_revision';
export const sqlite = `
ALTER TABLE requests ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE requests ADD COLUMN answered_revision INTEGER;
UPDATE requests SET answered_revision = 0 WHERE EXISTS (
 SELECT 1 FROM replies p WHERE p.request_id = requests.id AND p.at >= requests.updated_at
);
`;
export const postgres = sqlite;
