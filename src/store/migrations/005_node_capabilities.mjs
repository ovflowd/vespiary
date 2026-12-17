import { dialects } from './dialect.mjs';

// Every node registered so far ran agents, so existing rows keep doing so;
// the platform stays unknown until the node registers again.
export const id = '005_node_capabilities';

export const { sqlite, postgres } = dialects(`
ALTER TABLE nodes ADD COLUMN capabilities {{JSON}} NOT NULL DEFAULT '["agents"]';
ALTER TABLE nodes ADD COLUMN platform TEXT;
`);
