export const id = '081_automatic_provider';

export const sqlite = `
ALTER TABLE jobs ADD COLUMN automatic_provider INTEGER;
`;
export const postgres = sqlite;
