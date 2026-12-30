import { conflict, hasErrorCode } from '#core/errors.mjs';
import { decisionDetail } from '#services/decisions.mjs';
import { branchWarning } from '#services/work-base.mjs';

import { contributors, ownPart } from '../contributors.mjs';
import { digest } from './policy.mjs';
import { replaced } from './range-approval.mjs';
import { origins } from './repair-origin.mjs';
import { vetted } from './repair-policy.mjs';
import { group } from './summary.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry,Lane} from './types.d.ts' */
/** @import { policyFor } from './policy.mjs' */
/** @typedef {Pick<Awaited<ReturnType<typeof policyFor>>, 'autoLandAfterRepair'> & { checks: readonly unknown[] }} Rules */

/** @param {Entry} entry - Reviewed work
 * @returns {string} A single review of an exact change */
export const reviewKey = ({ id, head, review }) =>
  digest(JSON.stringify([id, head, review]));

/** @param {Entry} entry - Reviewed work
 * @returns {boolean} Whether the grant command can include this row */
export const canInclude = entry =>
  ['Waiting', 'Landing'].includes(group(entry)) && !entry.approved;

/** @param {Lane} lane - Current queue
 * @returns {Entry[]} Active work that still awaits personal approval */
export const waitingReviews = lane => lane.entries.filter(canInclude);

/** Earlier work that lands with an entry: what its combined range adds, and
 * check repairs, unless the queue found that the entry does not hold them.
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Approved work
 * @returns {Entry[]} The entries it replaced */
export function carried(lane, { range, repairs, ...entry }) {
  const heads = new Set(range?.bases.slice(0, -1));
  return replaced(lane, entry).filter(
    ({ id, head, gate }) =>
      heads.has(head) || (gate?.of && (repairs?.includes(id) ?? true))
  );
}

/** Only checks can tell whether what a queue fix wrote works, and only usage
 * whether another model reviewed it.
 * @param {Entry} entry - Work that would land
 * @param {Rules} policy - Queue requirements
 * @returns {boolean} Whether a person has to look at it */
const unconfirmed = ({ mergeFix }, { checks }) =>
  Boolean(mergeFix && (mergeFix !== 'independent' || !checks.length));

/** @param {Lane} lane - Current queue
 * @param {Entry} entry - Work needing approval
 * @param {Rules} policy - Queue requirements
 * @returns {string|undefined} Whether the candidate needs an individual approval */
export function candidateGrantReason(lane, entry, policy) {
  const { repair, candidate } = entry;
  const parts = [entry, ...carried(lane, entry)];
  const repaired =
    repair || parts.some(({ gate, mergeFix }) => gate?.of || mergeFix);
  if (entry.unproven && entry.unproven === candidate) {
    return entry.reason || 'A person must approve this candidate.';
  }
  if (
    (repair && !vetted(repair, candidate)) ||
    parts.some(part => unconfirmed(part, policy)) ||
    (!policy.autoLandAfterRepair && repaired)
  ) {
    return 'This repair needs individual approval.';
  }
}

/** Whether somebody answered a request to land this work and did not say yes.
 * The queue can rebuild the work, or a check pass later, but that answer was
 * about the change, so no standing approval lands it afterwards.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue of the request
 * @param {Entry} entry - Its work
 * @returns {Promise<boolean>} Whether there is such an answer */
const turnedDown = async ({ services }, { base }, { id }) => {
  const answered = await services.approvals.list({
    jobId: id,
    state: 'decided',
    limit: 200,
  });
  return answered.some(approval => {
    const { landing, options, choice } = decisionDetail(approval);
    if (landing?.base !== base) {
      return false;
    }
    // A request that is no decision has no options to choose a landing from.
    const picked = options?.find(({ label }) => label === choice);
    return (
      approval.state === 'denied' ||
      approval.dismissed === true ||
      (approval.state === 'approved' && picked?.action?.type !== 'land')
    );
  });
};

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Work whose reviews a grant would rely on
 * @returns {Promise<{warning?:string,reason?:string}|undefined>} Why the work
 * needs a person: the branch it was built for, or its review history */
export async function reviewDecisionReason(ctx, lane, entry) {
  const { jobs, projects } = ctx.services;
  const project = await projects.get(lane.project);
  const parts = new Set([entry, ...carried(lane, entry)]);
  for (const part of parts) {
    const bases = await jobs.workBases(project, [part.id]);
    const warning = branchWarning(bases.get(part.id), lane.base);
    if (warning) {
      return { warning };
    }
    const independent = await jobs.independentReview(part);
    if (!independent) {
      const latest = await jobs.latestReview(part.id);
      if (latest?.metadata.verdict === 'CHANGES REQUESTED') {
        return { reason: 'A later review asked for changes.' };
      }
      if (latest && latest.id !== part.review) {
        return { reason: 'A newer review superseded this approval.' };
      }
      return { reason: 'Review history requires individual approval.' };
    }
    for (const origin of origins(lane, part)) {
      parts.add(origin);
    }
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Work a grant would cover
 * @returns {Promise<string|undefined>} Why the work was refused */
export async function decisionRefusal(ctx, lane, entry) {
  // A newer round or a repair of work somebody turned down still holds it.
  for (const part of [entry, ...replaced(lane, entry)]) {
    const refused = await turnedDown(ctx, lane, part);
    if (refused) {
      return 'A request to land this work was answered without approving it.';
    }
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {string} actor - Owner viewing or granting coverage
 * @param {Rules} policy - Current landing policy
 * @returns {Promise<{id:string,key:string,reason?:string}[]>} Waiting review choices */
export async function grantReviews(ctx, lane, actor, policy) {
  const items = [];
  for (const entry of waitingReviews(lane)) {
    const reason = await waitingReason(ctx, lane, entry, { actor, policy });
    items.push({ id: entry.id, key: reviewKey(entry), reason });
  }
  return items;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Waiting work
 * @param {{actor:string,policy:Rules}} grant - Owner and current landing policy
 * @returns {Promise<string|undefined>} Why the work is outside this grant */
async function waitingReason(ctx, lane, entry, { actor, policy }) {
  const found = await reviewDecisionReason(ctx, lane, entry);
  if (found) {
    return found.warning ?? found.reason;
  }
  // A grant must cover each carried review separately. Replaced entries
  // cannot be selected as waiting work, even if they were reviewed independently.
  if (carried(lane, entry).length) {
    return 'This work carries an earlier review that cannot be included. Approve this landing separately.';
  }
  const { jobs } = ctx.services;
  const people = await (entry.people ?? contributors(ctx, lane, entry));
  const own = ownPart({ ...entry, people }, actor);
  if (own) {
    return `${own}.`;
  }
  try {
    const job = await jobs.get(entry.id);
    const latest = await jobs.latestRound(job);
    if (job.id !== latest.id || entry.supersededBy) {
      return 'A newer round superseded this work.';
    }
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }
    return 'The reviewed work is unavailable.';
  }
  return (
    candidateGrantReason(lane, entry, policy) ??
    decisionRefusal(ctx, lane, entry)
  );
}

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {Rules} policy - Saved rules
 * @param {{actor:string,includeWaiting:boolean,reviewKeys?:string[]}} choice - Confirmed selection
 * @returns {Promise<Pick<NonNullable<Lane['grant']>, 'covered'|'excluded'> | undefined>} Coverage for the exact earlier reviews */
export async function grantCoverage(
  ctx,
  lane,
  policy,
  { actor, includeWaiting, reviewKeys }
) {
  if (!includeWaiting) {
    if (reviewKeys) {
      throw conflict(
        'Select Include waiting work to authorize earlier reviews'
      );
    }
    return;
  }
  const earlier = await grantReviews(ctx, lane, actor, policy);
  const eligible = new Set(
    earlier.filter(item => !item.reason).map(item => item.key)
  );
  const covered = new Set(reviewKeys ?? eligible);
  if ([...covered].some(key => !eligible.has(key))) {
    throw conflict(
      'Waiting reviews changed. Refresh the queue and select them again'
    );
  }
  // An unticked review can share the grant's timestamp.
  const excluded = earlier
    .map(item => item.key)
    .filter(key => !covered.has(key));
  return { covered: [...covered].toSorted(), excluded: excluded.toSorted() };
}
