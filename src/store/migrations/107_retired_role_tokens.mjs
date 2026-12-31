import { dialects } from './dialect.mjs';

/** @import { Queryable } from '../types.d.ts' */

export const id = '107_retired_role_tokens';

// An older version, on a member not updated yet or after a rollback, still
// makes such tokens, so the backfill runs again at every start.
export const repeatBackfill = true;

export const { sqlite, postgres } = dialects(`
ALTER TABLE api_tokens ADD COLUMN retired INTEGER NOT NULL DEFAULT 0;
`);

/**
 * Ends the tokens with a role that somebody made by hand. They stay listed, so
 * that owners see which programs need a new one. Left alone: those of people
 * and machines, and those Vespiary makes for jobs, orchestrators, runners,
 * account checks and MCP clients that signed in, which their role and scope
 * give away.
 *
 * @param {Queryable} db - The migration's transaction
 * @returns {Promise<void>}
 */
export const backfill = async db => {
  await db.run(`UPDATE api_tokens SET retired = 1
 WHERE retired = 0 AND person_id IS NULL AND role <> 'node'
   AND NOT (
     COALESCE(scope, '') LIKE 'oauth:%'
     OR (role = 'agent' AND COALESCE(scope, '') LIKE 'job:%')
     OR (role = 'orchestrator'
       AND (COALESCE(scope, '') = 'orchestrator' OR COALESCE(scope, '') LIKE 'orchestrator:%'))
     OR (role = 'runner' AND COALESCE(scope, '') LIKE 'runner:%')
     OR (role = 'observer' AND COALESCE(scope, '') LIKE 'conform:%')
   )`);
};
