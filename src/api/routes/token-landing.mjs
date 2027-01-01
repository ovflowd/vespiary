import { isGranted } from '#access/groups.mjs';
import { forbidden, hasErrorCode } from '#core/errors.mjs';
import { assertTokenWork } from '#git/queue/landing-approval.mjs';
import { tokenProof } from '#git/queue/token-approval.mjs';

import { isPersonToken, principalOf } from '../auth/rights.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Entry, Lane } from '#git/queue/merge.mjs' */
/** @import { Auth } from '../types.d.ts' */

/** A person's own token approves a landing where they may and its list lets it
 * decide approvals. The token of a client that signed in over MCP, which was
 * told it approves nothing, gets no further than `/mcp`.
 * @param {Auth} auth - A person's token
 * @param {{ id: string, name: string }} [project] - Where; none for a token
 * that can do everything an owner can */
export const assertTokenMayLand = (auth, project) => {
  const held =
    auth.role === 'admin' ||
    (project !== undefined && isGranted(principalOf(auth), 'land', project));
  if (!held) {
    throw forbidden(
      'A token approves a landing only if its person may approve landings in this project and its list lets it decide approvals.'
    );
  }
};

/** @param {Auth} auth - Who approves
 * @returns {string|undefined} The passkey or the token their approval rests on */
export const proofOf = auth =>
  isPersonToken(auth)
    ? tokenProof(String(auth.tokenId))
    : (auth.confirmedWith ?? undefined);

/** A program is named as itself, and what it adds counts as the work of its
 * person (`contributors`). Its approval of a landing is that person's.
 * @param {Auth} auth - Who gives a queue command
 * @param {string} action - The command
 * @returns {{ byToken: boolean, actor: string, passkey: string|undefined }}
 * Whether a token approves, in whose name, and what that rests on */
export const commandCaller = (auth, action) => {
  const program = isPersonToken(auth);
  const byToken = program && action === 'approve';
  const inPerson = Boolean(auth.personId) && (byToken || !program);
  return {
    byToken,
    actor: inPerson ? `person:${auth.personId}` : auth.actor,
    passkey: proofOf(auth),
  };
};

/** @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - A person's token
 * @param {{ lane: Lane, entry: Entry }} work - Tested work
 * @returns {Promise<string|undefined>} Why this token cannot approve it, if
 * its person could on the dashboard */
export const tokenDenial = async (ctx, auth, { lane, entry }) => {
  try {
    assertTokenMayLand(auth, { id: lane.project, name: lane.name });
    await assertTokenWork(ctx, lane, entry, `person:${auth.personId}`);
  } catch (error) {
    if (!hasErrorCode(error, 'E_FORBIDDEN')) {
      throw error;
    }
    return /** @type {Error} */ (error).message;
  }
};
