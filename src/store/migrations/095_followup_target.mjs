export const id = '095_followup_target';

// Only the registry can resolve a target for an independent follow-up.
export const sqlite = 'ALTER TABLE jobs ADD COLUMN followup_target TEXT;';
export const postgres = sqlite;
