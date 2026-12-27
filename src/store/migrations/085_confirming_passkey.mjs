import { dialects } from './dialect.mjs';

// The passkey that last confirmed in a session, which need not be the one it
// was signed in with. An approval keeps this one, so removing it takes the
// approval back.
export const id = '085_confirming_passkey';

export const { sqlite, postgres } = dialects(`
ALTER TABLE web_sessions ADD COLUMN confirmed_with TEXT;
`);
