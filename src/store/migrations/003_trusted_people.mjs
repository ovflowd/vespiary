import { dialects } from './dialect.mjs';

// Aliases, a description the orchestrator reads as context, and permissions of
// their own. Existing people keep what their roles give: `permissions` stays
// null until someone sets it.
export const id = '003_trusted_people';

export const { sqlite, postgres } = dialects(`
ALTER TABLE people ADD COLUMN aliases {{JSON}} NOT NULL DEFAULT '[]';
ALTER TABLE people ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE people ADD COLUMN permissions {{JSON}};
`);
