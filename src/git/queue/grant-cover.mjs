import { ownPart } from '../contributors.mjs';
import { inherited, ofThisVersion } from './entry-approvals.mjs';
import { digest } from './policy.mjs';
import { replaced } from './range-approval.mjs';
import { vetted } from './repair-policy.mjs';

/** @import { Entry, Lane } from './types.d.ts' */
/** @import { policyFor } from './policy.mjs' */
/** @typedef {Pick<Lane,'entries'|'grant'>} Granted */
/** @typedef {Pick<Awaited<ReturnType<typeof policyFor>>,'approvalMode'|'autoLandAfterRepair'|'checkReaders'> & {checks?:string[][]}} Policy */

// What work a standing or automatic approval is about. Whether it still stands
// is in `approvals.mjs`.

/** @param {Entry} entry - Reviewed work
 * @returns {string} A single review of an exact change */
export const reviewKey = ({ id, head, review }) =>
  digest(JSON.stringify([id, head, review]));

/** @param {Entry} entry - Reviewed work
 * @returns {string} An exact change, whoever reviewed it */
export const commitKey = ({ id, head }) => digest(JSON.stringify([id, head]));

/** A grant stored by an earlier release names the review only.
 * @param {NonNullable<Lane['grant']>} grant - Current authorization
 * @param {Entry} entry - Reviewed work
 * @returns {boolean} Whether its giver left it out */
const excludes = ({ excluded, excludedCommits }, entry) =>
  Boolean(
    excludedCommits?.includes(commitKey(entry)) ||
    excluded?.includes(reviewKey(entry))
  );

/** The actor is the last person who approved, or whoever gave the grant that
 * completes the number.
 * @param {Entry} entry - Work selected to land
 * @returns {boolean} Whether it lands on a grant */
export const restsOnGrant = entry =>
  !ofThisVersion(entry).some(({ by }) => by === entry.actor);

/** Earlier work that lands with an entry: what its combined range adds, and
 * check repairs, unless the queue found that the entry does not hold them.
 * @param {Granted} lane - Current queue
 * @param {Entry} entry - Approved work
 * @returns {Entry[]} The entries it replaced */
export function carried(lane, { range, repairs, ...entry }) {
  const heads = new Set(range?.bases.slice(0, -1));
  return replaced(lane, entry).filter(
    ({ id, head, gate }) =>
      heads.has(head) || (gate?.of && (repairs?.includes(id) ?? true))
  );
}

/** @param {Entry} entry - Reviewed work
 * @param {NonNullable<Lane['grant']>} grant - Current authorization
 * @returns {boolean} Whether the grant covers this review. One left unticked
 * can share its timestamp, so it is named */
export const includesReview = (entry, grant) =>
  !excludes(grant, entry) &&
  (grant.since <= entry.reviewedAt ||
    Boolean(grant.covered?.includes(reviewKey(entry))));

/** Only checks can tell whether what a queue fix wrote works, and only usage
 * whether another model reviewed it.
 * @param {Entry} entry - Work that would land
 * @param {Policy} policy - Queue requirements
 * @returns {boolean} Whether a person has to look at it */
const unconfirmed = ({ mergeFix }, { checks }) =>
  Boolean(mergeFix && (mergeFix !== 'independent' || !checks?.length));

/** @param {Entry[]} parts - All reviews carried into the landing
 * @param {NonNullable<Lane['grant']>} grant - Current authorization
 * @returns {string|undefined} Why a review falls outside the grant */
function outsideGrant(parts, grant) {
  for (const part of parts) {
    if (ownPart(part, grant.actor)) {
      return 'The owner who granted approval contributed to this work.';
    }
    if (excludes(grant, part)) {
      return 'This review was excluded from the grant.';
    }
    if (!includesReview(part, grant)) {
      return 'Reviewed before approval. Include waiting work or approve this landing separately.';
    }
  }
}

/** @param {Entry} entry - Work needing approval
 * @param {Entry[]} parts - It and the earlier work that lands with it
 * @param {Policy} policy - Queue requirements
 * @returns {boolean} Whether what an agent made of it needs a person */
function needsPerson({ repair, candidate }, parts, policy) {
  const repaired =
    repair || parts.some(({ gate, mergeFix }) => gate?.of || mergeFix);
  return Boolean(
    // Nobody asked for a CI repair, so no approval given before knows it.
    parts.some(part => part.ciRepairWork) ||
    (repair && !vetted(repair, candidate)) ||
    parts.some(part => unconfirmed(part, policy)) ||
    (!policy.autoLandAfterRepair && repaired)
  );
}

/** What keeps any grant from covering a candidate, whoever gives it and when.
 * @param {Granted} lane - Current queue
 * @param {Entry} entry - Work needing approval
 * @param {Policy} policy - Queue requirements
 * @returns {string|undefined} Why it needs an individual approval */
export function candidateGrantReason(lane, entry, policy) {
  if (entry.unproven && entry.unproven === entry.candidate) {
    return entry.reason || 'A person must approve this candidate.';
  }
  if (inherited(entry, policy)) {
    return 'Checks that also fail on the target need individual approval.';
  }
  return needsPerson(entry, [entry, ...carried(lane, entry)], policy)
    ? 'This repair needs individual approval.'
    : undefined;
}

/** A grant must cover the entry and all that lands with it. It never covers
 * work its giver had a part in, and a waived review leaves a changed patch to a
 * person.
 * @param {Granted} lane - Current queue and grant
 * @param {Entry} entry - Tested candidate
 * @param {number} now - Leader time
 * @param {Policy} policy - Queue requirements
 * @returns {string|undefined} Why no grant covers this entry */
export function grantReason(lane, entry, now, policy) {
  const { grant } = lane;
  if (
    !grant ||
    policy.approvalMode !== (grant.automatic ? 'automatic' : 'standing')
  ) {
    return 'An owner must activate approval with a passkey.';
  }
  if (grant.until <= now) {
    return 'The approval window expired.';
  }
  return (
    candidateGrantReason(lane, entry, policy) ??
    outsideGrant([entry, ...carried(lane, entry)], grant)
  );
}

/** @param {Granted} lane - Current queue and grant
 * @param {Entry} entry - Tested candidate
 * @param {number} now - Leader time
 * @param {Policy} policy - Queue requirements
 * @returns {string|undefined} Who gave the grant, if it covers this entry */
export const grantCovers = (lane, entry, now, policy) =>
  grantReason(lane, entry, now, policy) ? undefined : lane.grant?.actor;
