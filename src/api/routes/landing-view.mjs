import {
  approversOf,
  mayApprove,
  namesOf,
  NEEDS_OWNER,
} from '#git/queue/approvals.mjs';
import { ORCHESTRATOR } from '#git/queue/constants.mjs';
import { policyFor } from '#git/queue/policy.mjs';
import { tally } from '#git/queue/tally.mjs';

import { isPersonToken } from '../auth/rights.mjs';
import { tokenDenial } from './token-landing.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry,Lane} from '#git/queue/merge.mjs' */
/** @import {Auth} from '../types.d.ts' */
/**
 * @typedef {object} Viewed
 * @property {string} [landingDenied] - Why this caller cannot approve
 * @property {{name:string,at?:number,standing?:boolean}[]} [counted] - Who counts now
 * @property {number} [needed] - How many it takes, if more than one or some are given
 * @property {string[]} [turnedDown] - Whose rejection holds the work
 * @property {string} [short] - Why nobody will reach the number
 */

/** @param {ModuleContext} ctx - Daemon
 * @param {Pick<Lane,'project'|'name'|'base'|'entries'|'grant'>} lane - Queue of the entry
 * @param {Entry} entry - Tested work
 * @returns {Promise<Viewed>} The approvals it has and lacks. Nothing to say while one is needed and none given */
const standing = async (ctx, lane, entry) => {
  const project = await ctx.services.projects.get(lane.project);
  const policy = await policyFor(ctx, project);
  const { kept, granted, turned, needed } = await tally(
    ctx,
    lane,
    entry,
    policy
  );
  const names = await namesOf(
    ctx,
    kept.map(({ by }) => by)
  );
  /** @type {NonNullable<Viewed['counted']>} */
  const counted = kept.map(({ at }, i) => ({ name: names[i], at }));
  // The orchestrator is no standing approval, and waits for checks of its own.
  if (
    granted &&
    granted !== ORCHESTRATOR &&
    !kept.some(({ by }) => by === granted)
  ) {
    const [name] = await namesOf(ctx, [granted]);
    counted.push({ name, standing: true });
  }
  /** @type {Viewed} */
  const view = {};
  if (counted.length) {
    view.counted = counted;
  }
  if (counted.length || needed > 1) {
    view.needed = needed;
  }
  if (turned.length) {
    view.turnedDown = await namesOf(ctx, turned);
  }
  if (needed > 1) {
    const able = await approversOf(ctx, lane);
    if (able.length + (granted ? 1 : 0) < needed) {
      view.short = `Needs ${needed} approvals, only ${able.length} ${able.length === 1 ? 'person' : 'people'} can give one`;
    }
  }
  return view;
};

const UNKNOWN = 'Vespiary cannot tell who can approve this. Its log says why.';

/** @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Caller
 * @param {Pick<Lane,'project'|'name'|'base'|'entries'|'grant'>} lane - Queue of the entry
 * @param {Entry} entry - Tested work
 * @returns {Promise<Viewed>} Where its approvals stand, and why this caller cannot approve */
const answerFor = async (ctx, auth, lane, entry) => {
  const view = await standing(ctx, lane, entry);
  const token = isPersonToken(auth);
  if (!token && (auth.via !== 'web' || !auth.personId)) {
    return { ...view, landingDenied: NEEDS_OWNER };
  }
  const actor = `person:${auth.personId}`;
  let { denied } = await mayApprove(ctx, lane, entry, actor);
  if (!denied && token) {
    const work = { lane: /** @type {Lane} */ (lane), entry };
    denied = await tokenDenial(ctx, auth, work);
  }
  return denied ? { ...view, landingDenied: denied } : view;
};

/** Say beforehand what the queue would answer this caller. Work it cannot judge
 * says so, and the list it is in still opens.
 * @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Caller
 * @param {Pick<Lane,'project'|'name'|'base'|'entries'|'grant'>} lane - Queue of the entry
 * @param {Entry} entry - Tested work
 * @returns {Promise<Viewed>} Where its approvals stand, and why this caller cannot approve */
export const landingView = async (ctx, auth, lane, entry) => {
  try {
    const view = await answerFor(ctx, auth, lane, entry);
    return view;
  } catch (error) {
    ctx.log.warn({ err: error, job: entry.id }, 'Cannot judge a landing');
    return { landingDenied: UNKNOWN };
  }
};
