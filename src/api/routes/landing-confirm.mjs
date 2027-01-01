import { assertConfirmed, counted } from '#access/sensitive.mjs';
import { forbidden } from '#core/errors.mjs';
import { approvalsOf, ofThisVersion } from '#git/queue/entry-approvals.mjs';
import { lanes } from '#git/queue/merge.mjs';

/** @import { ConfirmLoosening, LandingChange } from '#services/settings-types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Auth } from '../types.d.ts' */

/** @param {ModuleContext} ctx - Daemon
 * @param {LandingChange} change - A lower minimum
 * @returns {Promise<number>} Waiting work whose approvals become enough with it */
const unblocked = async (ctx, { before, after, project }) => {
  const queues = await lanes(ctx);
  let jobs = 0;
  for (const queue of queues) {
    const found = await ctx.services.projects.get(queue.project);
    const { rules } = /** @type {any} */ (found.providerOverrides);
    const applies = project
      ? queue.project === project.id
      : rules?.minApprovals === undefined;
    for (const entry of applies ? queue.entries : []) {
      const given = approvalsOf(entry).length && ofThisVersion(entry).length;
      if (
        entry.state === 'needs decision' &&
        given >= after.minApprovals &&
        given < before.minApprovals
      ) {
        jobs += 1;
      }
    }
  }
  return jobs;
};

/** How a request from the dashboard loosens the landing approval rule: with a
 * passkey. Tokens and the CLI socket are refused. Who may ask is for the caller.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Request identity
 * @returns {ConfirmLoosening} Asks */
export const confirmLoosening = (ctx, auth) => async change => {
  const { before, after } = change;
  let { sentence } = change;
  if (after.minApprovals < before.minApprovals) {
    const jobs = await unblocked(ctx, change);
    if (jobs) {
      sentence += `. ${counted(jobs, 'waiting job')} may then land`;
    }
  }
  const approves = after.orchestratorApproves && !before.orchestratorApproves;
  if (approves && after.minApprovals === 1) {
    sentence += '. Waiting jobs that qualify will land at once';
  }
  await assertConfirmed(ctx, auth, {
    line: 'landing',
    sessionOnly: true,
    sentence,
  });
};

/** How a caller may loosen a landing approval rule: an owner of the server
 * with a passkey, anyone else not at all.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Request identity
 * @returns {ConfirmLoosening | undefined} Asks, or nothing */
export const ownerLoosening = (ctx, auth) =>
  auth.role === 'admin' ? confirmLoosening(ctx, auth) : undefined;

/** How a change of a project loosens its landing approval rule: with a passkey,
 * by an owner or by who manages the project, which the route has checked. What
 * a move to another repository leaves behind stays for owners.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Request identity
 * @returns {ConfirmLoosening} Asks */
export const projectLoosening = (ctx, auth) => {
  const confirm = confirmLoosening(ctx, auth);
  return async change => {
    if (auth.role !== 'admin' && !change.ownRule) {
      throw forbidden(
        `${change.sentence}. Only an owner can do this, on the dashboard with a passkey`
      );
    }
    await confirm(change);
  };
};
