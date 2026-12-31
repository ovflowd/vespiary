export const id = '095_recovery_origin';

// Queue-owned provenance is separate from historical caller metadata.
export const sqlite = 'ALTER TABLE jobs ADD COLUMN recovery_origin TEXT;';
export const postgres = sqlite;
