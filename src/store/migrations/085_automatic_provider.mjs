export const id = '085_automatic_provider';
export const replaces = '083_automatic_provider';
export const previousId = '081_automatic_provider';

export const sqlite = `
ALTER TABLE jobs ADD COLUMN automatic_provider INTEGER;
`;
export const postgres = sqlite;
