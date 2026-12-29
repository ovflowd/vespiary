import { MINUTE_MS } from '#core/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { onOneLine } from '#core/text.mjs';
import { decisionDetail } from '#services/decisions.mjs';
import { authorityRevision } from '#services/landing-revisions.mjs';
import { branchWarning } from '#services/work-base.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { ownPart } from '../contributors.mjs';
import { requiredCheckReader } from '../required-reader.mjs';
import { landingTip, landingUnits } from './batch.mjs';
import { holdsRight, NEEDS_OWNER, takeBack } from './landing-approval.mjs';
import { digest, laneFor, policyFor } from './policy.mjs';
import { replaced } from './range-approval.mjs';
import { origins } from './repair-origin.mjs';
import { vetted } from './repair-policy.mjs';
import { transient } from './retry.mjs';
import { failureText, group } from './summary.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane,QueuePosition} from './types.d.ts' */
/** @typedef {Pick<Awaited<ReturnType<typeof policyFor>>,'approvalMode'|'autoLandAfterRepair'|'requiredChecks'> & {checks: readonly unknown[]}} Rules */

/** @param {Entry} entry - Reviewed work
 * @returns {string} A single review of an exact change */
const reviewKey = ({ id, head, review }) =>
  digest(JSON.stringify([id, head, review]));

/** @param {Entry} entry - Reviewed work
 * @returns {boolean} Whether the existing grant command can include this row */
const canInclude = entry =>
  ['Waiting', 'Landing'].includes(group(entry)) && !entry.approved;

/** @param {Entry} entry - Reviewed work
 * @param {NonNullable<Lane['grant']>} grant - Valid landing grant
 * @returns {boolean} Whether its review falls within the grant */
const includesReview = (entry, grant) =>
  grant.since <= entry.reviewedAt ||
  Boolean(grant.covered?.includes(reviewKey(entry)));

/** @param {Entry} entry - Reviewed work
 * @param {Lane['grant']} grant - Grant after the authority check
 * @param {number} now - Server time
 * @param {Rules['approvalMode']} mode - Saved approval policy
 * @returns {'covered' | 'waiting' | undefined} Review coverage before landing checks */
export function grantReview(entry, grant, now, mode) {
  if (mode === 'per-entry' || !canInclude(entry)) {
    return;
  }
  const active =
    grant &&
    grant.until > now &&
    mode === (grant.automatic ? 'automatic' : 'standing');
  return active && includesReview(entry, grant) ? 'covered' : 'waiting';
}

/** @param {Lane} lane - Current queue
 * @returns {string[]} Only active work already in this queue */
const waitingReviews = lane =>
  lane.entries.filter(canInclude).map(reviewKey).toSorted();

/** @param {Lane} lane - Queue shown to the owner
 * @param {boolean} includeWaiting - Also cover this snapshot of earlier reviews
 * @returns {string} Confirmation bound to the policy and optionally the work */
export const grantScope = (lane, includeWaiting) =>
  digest(
    JSON.stringify([lane.terms, includeWaiting ? waitingReviews(lane) : null])
  );

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {Lane} lane - Branch being authorized
 * @param {string[][]} checks - Local commands */
async function warnNoChecks(ctx, p, lane, checks) {
  if (checks.length) {
    return;
  }
  await ctx.services.eventsLog.append('alert', {
    subject: { kind: 'project', id: p.id },
    data: {
      kind: 'merge.no-local-checks',
      projectId: p.id,
      level: 'warn',
      alertTitle: 'No local merge checks selected',
      details: { base: lane.base },
      text: `${p.name}/${lane.base} has standing approval with no local checks. Configure merge queue checks or rely on required host checks alone.`,
    },
  });
}

/** Give a standing approval, which counts from now on.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Its queue
 * @param {{actor:string,hours?:number,scope?:string,includeWaiting?:boolean}} command - Who gives it, and for how long */
export const grantStanding = async (
  ctx,
  p,
  lane,
  { actor, hours, scope, includeWaiting = false }
) => {
  const { policy, terms } = await laneFor(ctx, p, lane.base);
  const { approvalMode, approvalHours, checks, requiredChecks } = policy;
  const automatic = approvalMode === 'automatic';
  if (automatic && hours !== undefined) {
    throw conflict('Automatic landing has no time limit');
  }
  if (
    terms !== lane.terms ||
    ((automatic || requiredChecks || includeWaiting || scope !== undefined) &&
      scope !== grantScope(lane, includeWaiting))
  ) {
    throw conflict('Refresh the queue and confirm its landing rules again');
  }
  if (approvalMode === 'per-entry') {
    throw conflict('Select standing approval in merge queue settings first');
  }
  const revision = await authorityRevision(ctx.services.kv, actor);
  const held = await holdsRight(ctx, lane, actor);
  if (!held) {
    throw forbidden(NEEDS_OWNER);
  }
  await warnNoChecks(ctx, p, lane, checks);
  const since = ctx.clock.now();
  const length = Math.min(hours ?? approvalHours, approvalHours);
  lane.grant = {
    actor,
    since,
    authorityRevision: revision,
    ...(automatic
      ? { automatic: true, until: Number.MAX_SAFE_INTEGER }
      : { until: since + length * 3600000 }),
    ...(includeWaiting && { covered: waitingReviews(lane) }),
  };
  reconsiderSelected(lane);
};

/** @param {Entry} entry - Tested candidate
 * @returns {boolean} Whether a person approved exactly this base and candidate */
export const byPerson = ({
  approved,
  approvedBase,
  approvedHead,
  base,
  candidate,
}) => Boolean(approved && approvedBase === base && approvedHead === candidate);

/** Select landings again under the new grant, keeping their test evidence.
 * @param {Lane} lane - Queue with the replacement grant */
function reconsiderSelected(lane) {
  for (const entry of lane.entries) {
    if (entry.state === 'landing' && !byPerson(entry)) {
      takeBack(lane, entry);
    }
  }
}

/** Earlier work that lands with an entry: what its combined range adds, and
 * check repairs, unless the queue found that the entry does not hold them.
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Approved work
 * @returns {Entry[]} The entries it replaced */
function carried(lane, { range, repairs, ...entry }) {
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

/** Who allows an entry to land. A standing grant must cover the entry and all
 * that lands with it. A waived review leaves a changed patch to the owner.
 * @param {Lane} lane - Current queue and grant
 * @param {Entry} entry - Tested candidate
 * @param {number} now - Current time
 * @param {Rules} policy - Queue requirements
 * @returns {string|undefined} Nobody if it needs a decision */
export function approver(lane, entry, now, policy) {
  if (byPerson(entry)) {
    return entry.approved;
  }
  return grantReason(lane, entry, now, policy) ? undefined : lane.grant?.actor;
}

/** @param {Entry[]} parts - All reviews carried into the landing
 * @param {NonNullable<Lane['grant']>} grant - Current authorization
 * @returns {string|undefined} Why a review falls outside the grant */
function outsideGrant(parts, grant) {
  for (const part of parts) {
    if (ownPart(part, grant.actor)) {
      return 'The owner who granted approval contributed to this work.';
    }
    if (!includesReview(part, grant)) {
      return 'Reviewed before approval. Include waiting work or approve this landing separately.';
    }
  }
}

/** @param {Lane} lane - Current queue
 * @param {Entry} entry - Work needing approval
 * @param {number} now - Leader time
 * @param {Rules} policy - Queue requirements
 * @returns {string|undefined} Why no grant covers this entry */
export function grantReason(lane, entry, now, policy) {
  const { repair, candidate } = entry;
  const { grant } = lane;
  const parts = [entry, ...carried(lane, entry)];
  const repaired =
    repair || parts.some(({ gate, mergeFix }) => gate?.of || mergeFix);
  if (
    !grant ||
    policy.approvalMode !== (grant.automatic ? 'automatic' : 'standing')
  ) {
    return 'An owner must activate approval with a passkey.';
  }
  if (grant.until <= now) {
    return 'The approval window expired.';
  }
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
  return outsideGrant(parts, grant);
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {string} base - Protected branch
 * @returns {Promise<(sha: string, named?: boolean, selected?: string[]) => Promise<boolean>>}
 * The check reader scoped to the selected project and base.
 */
const checkReader = (ctx, project, base) =>
  (ctx.requiredChecks ?? requiredCheckReader)(
    ctx,
    project,
    qualifiedBranchName(base)
  );

const waits = 'The standing approval waits for the required checks of';
const selectedWaits = 'Waiting for successful GitHub checks';

/** After this long a person is asked too, because a check may never report. */
const ASK_AFTER_MS = 30 * MINUTE_MS;

/** @param {Entry} entry - Queue entry
 * @returns {boolean} Whether its standing approval waits for checks */
export const waitsForChecks = ({ reason }) =>
  Boolean(reason?.startsWith(waits));

/** @param {Entry} entry - Queue entry
 * @returns {boolean} Whether the current reason is a required check wait */
const hasCheckWaitReason = entry =>
  waitsForChecks(entry) || Boolean(entry.reason?.startsWith(selectedWaits));

/** @param {Entry} entry - Work that waits for checks
 * @param {number} now - Current time
 * @returns {boolean} Whether a person should hear of it by now */
export const waitedLong = ({ checksWait }, now) =>
  Boolean(checksWait) && now - Number(checksWait?.since) >= ASK_AFTER_MS;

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
 * @param {Lane} lane - Protected branch
 * @param {Entry[]} granted - Work that would land on the standing approval
 * @returns {Promise<boolean>} Whether the history of a review or decision
 * requires personal approval */
const refuseHistory = async (ctx, lane, granted) => {
  let found = false;
  for (const item of granted) {
    const required = await needsReviewDecision(ctx, lane, item);
    if (required) {
      found = true;
      continue;
    }
    // A newer round or a repair of work somebody turned down still holds it.
    for (const part of [item, ...replaced(lane, item)]) {
      const refused = await turnedDown(ctx, lane, part);
      if (refused) {
        item.unproven = item.candidate;
        item.reason =
          'The standing approval does not apply: a request to land this work was answered without approving it';
        found = true;
        break;
      }
    }
  }
  return found;
};

/** Check every review a grant relies on, including work inside a repair.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested work
 * @returns {Promise<boolean>} Whether a personal decision is required */
export async function needsReviewDecision(ctx, lane, entry) {
  if (byPerson(entry)) {
    return false;
  }
  const parts = new Set([entry, ...carried(lane, entry)]);
  const project = await ctx.services.projects.get(lane.project);
  for (const part of parts) {
    const bases = await ctx.services.jobs.workBases(project, [part.id]);
    const warning = branchWarning(bases.get(part.id), lane.base);
    const independent = await ctx.services.jobs.independentReview(part);
    if (warning || !independent) {
      entry.unproven = entry.candidate;
      entry.reason =
        warning ??
        'The standing approval does not apply. Review the history and approve this candidate in the merge queue.';
      return true;
    }
    for (const origin of origins(lane, part)) {
      parts.add(origin);
    }
  }
  return false;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned project
 * @param {{lane:Lane,candidate:string,items:Entry[],named:boolean,selected?:string[]}} target - Exact tip and checks
 * @returns {Promise<boolean>} Whether this push must wait */
async function holdChecks(
  ctx,
  project,
  { lane, candidate, items, named, selected }
) {
  const now = ctx.clock.now();
  const waiting = !named
    ? `${selectedWaits}: ${selected?.join(', ')}`
    : `${waits} ${candidate}`;
  let reason = waiting;
  let refused = false;
  try {
    const ready = await checkReader(ctx, project, lane.base);
    const passed = await ready(candidate, named, selected);
    if (passed) {
      return false;
    }
  } catch (error) {
    refused = named && !transient(error);
    // It can quote the name of a check, which the host chose.
    const why = onOneLine(failureText(error));
    reason = refused
      ? `The standing approval does not apply, so a person has to approve this. ${why}`
      : `${waiting}. ${why}`;
  }
  for (const item of items) {
    item.reason = reason;
    if (refused) {
      item.unproven = item.candidate;
    } else if (named && item.checksWait?.candidate !== candidate) {
      item.checksWait = { candidate, since: now };
    }
  }
  return true;
}

/** Both grants require protected checks on the pushed tip. Selected checks
 * apply in addition, even to individually approved work.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {QueuePosition} work - Leader of a batch, or single entry
 * @param {Rules} policy - Queue requirements
 * @returns {Promise<boolean>} Whether it must not land now */
export async function holdGranted(ctx, project, { lane, entry }, policy) {
  const now = ctx.clock.now();
  const units = landingUnits(lane, entry);
  const granted = units.filter(
    item => !byPerson(item) && (item.actor ?? approver(lane, item, now, policy))
  );
  const selected = policy.requiredChecks;
  const explicit = Boolean(selected?.length);
  if (granted.length || explicit) {
    const refusedByHistory = await refuseHistory(ctx, lane, granted);
    if (refusedByHistory) {
      return true;
    }
    const { candidate = '' } = landingTip(lane, entry);
    const held = await holdChecks(ctx, project, {
      lane,
      candidate,
      items: granted.length ? granted : units,
      named: granted.length > 0,
      selected,
    });
    if (held) {
      return true;
    }
  }
  // The tip passed or no longer needs checks. Members that gained individual
  // approval may still carry the reason from an earlier read of the same tip.
  for (const item of units) {
    if (hasCheckWaitReason(item)) {
      delete item.reason;
    }
  }
  return false;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {Lane} lane - Protected branch
 * @param {Entry} entry - Tested candidate
 * @returns {Promise<boolean>}
 * True only when the current candidate has the required positive checks.
 */
export async function ciReady(ctx, project, lane, entry) {
  const ready = await checkReader(ctx, project, lane.base);
  const policy = await policyFor(ctx, project);
  if (policy.pauseOnRedBase && entry.base) {
    try {
      const green = await ready(entry.base);
      if (!green) {
        return false;
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes('Required CI failed')
      ) {
        lane.paused = true;
        throw conflict(`Base ${error.message}`);
      }
      throw error;
    }
  }
  return ready(entry.candidate ?? '');
}
