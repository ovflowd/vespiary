export const id = '082_checked_out_base';

// Checkout evidence must come from the lease holder, including after upgrade
// from releases that accepted arbitrary keys in job metadata.
export const sqlite = 'ALTER TABLE jobs ADD COLUMN checked_out_base TEXT;';
export const postgres = sqlite;
