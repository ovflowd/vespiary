import { dialects } from './dialect.mjs';

// Until when a session's passkey confirmation counts, under the window it was
// given in: a longer window set later brings no old confirmation back.
export const id = '111_confirmation_window';

export const { sqlite, postgres } = dialects(`
ALTER TABLE web_sessions ADD COLUMN confirmed_until BIGINT;
`);
