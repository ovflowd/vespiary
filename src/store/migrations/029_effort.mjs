export const id = '029_effort';
export const sqlite = `
ALTER TABLE jobs ADD COLUMN effort TEXT;
ALTER TABLE jobs ADD COLUMN node_targets TEXT;
ALTER TABLE usage ADD COLUMN effort TEXT;
`;
export const postgres = sqlite;
