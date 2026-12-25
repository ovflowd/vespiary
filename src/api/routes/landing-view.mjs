import { landingRight, NEEDS_OWNER } from '#git/queue/landing-approval.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry,Lane} from '#git/queue/merge.mjs' */
/** @import {Auth} from '../types.d.ts' */
/** @typedef {{landingDenied?:string}} Viewed */

/** Say beforehand what the queue would answer this caller.
 * @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Caller
 * @param {Pick<Lane,'project'|'name'|'entries'>} lane - Queue of the entry
 * @param {Pick<Entry,'id'|'author'|'requester'|'people'>} entry - Tested work
 * @returns {Promise<Viewed>} Why they cannot approve its landing, or nothing if they can */
export const landingView = async (ctx, auth, lane, entry) => {
  if (auth.via !== 'web' || auth.role !== 'admin' || !auth.personId) {
    return { landingDenied: NEEDS_OWNER };
  }
  const actor = `person:${auth.personId}`;
  const { denied } = await landingRight(ctx, lane, entry, actor);
  return denied ? { landingDenied: denied } : {};
};
