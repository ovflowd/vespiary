import { dialects } from './dialect.mjs';

export const id = '127_token_boxes';

// The switches of a narrowed token; no token has any yet, and those from before
// keep acting by their list. A narrowed one has an empty list and a digest that
// versions before this do not know, so they refuse it.
export const { sqlite, postgres } = dialects(`
ALTER TABLE api_tokens ADD COLUMN areas {{JSON}};
`);
