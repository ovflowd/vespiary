import { dialects } from './dialect.mjs';

// A confirmation of a destructive call has no job, so it says itself which
// project it acts on. Only Vespiary sets it.
export const id = '090_approval_project';
/** Its number in builds of the 0.2.0 branch. */
export const developmentId = '086_approval_project';

export const { sqlite, postgres } = dialects(`
ALTER TABLE approvals ADD COLUMN project_id TEXT;
`);
