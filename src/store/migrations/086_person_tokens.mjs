import { dialects } from './dialect.mjs';

// Tokens that act as their person, and which token did something. No token
// changes: one from before keeps its role, and one from after has a digest
// that versions before this do not know, so they refuse it.
//
// The orchestrator and clients that signed in get another token again and
// again. They now ask for an approval under their scope (`principalOfToken`),
// and could not use the ones they asked for before.
export const id = '086_person_tokens';
/** Its number in builds of the 0.2.0 branch. */
export const developmentId = '082_person_tokens';

export const { sqlite, postgres } = dialects(`
ALTER TABLE api_tokens ADD COLUMN person_id TEXT;
ALTER TABLE api_tokens ADD COLUMN permissions {{JSON}};
ALTER TABLE audit ADD COLUMN token_id TEXT;
UPDATE approvals SET requester_id = (
  SELECT t.scope FROM api_tokens t WHERE t.id = approvals.requester_id
) WHERE requester_id IN (
  SELECT id FROM api_tokens
   WHERE scope LIKE 'oauth:%' OR (role = 'orchestrator' AND scope IS NOT NULL)
);
`);
