import { MINUTE_MS } from '#core/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { onOneLine } from '#core/text.mjs';
import { authorityRevision } from '#services/landing-revisions.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { ownPart } from '../contributors.mjs';
import { requiredCheckReader } from '../required-reader.mjs';
import { landingTip, landingUnits } from './batch.mjs';
import {
  candidateGrantReason,
  carried,
  decisionRefusal,
  grantCoverage,
  reviewDecisionReason,
  reviewKey,
  waitingReviews,
} from './grant-reviews.mjs';
import { holdsRight, NEEDS_OWNER, takeBack } from './landing-approval.mjs';
import { digest, laneFor, policyFor } from './policy.mjs';
import { transient } from './retry.mjs';
import { failureText } from './summary.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane,QueuePosition} from './types.d.ts' */
/** @typedef {Pick<Awaited<ReturnType<typeof policyFor>>,'approvalMode'|'autoLandAfterRepair'|'requiredChecks'> & {checks: readonly unknown[]}} Rules */

/** @param {Lane} lane - Queue shown to the owner
 * @param {boolean} includeWaiting - Also cover this snapshot of earlier reviews
 * @returns {string} Confirmation bound to the policy and optionally the work */
export const grantScope = (lane, includeWaiting) =>
  digest(
    JSON.stringify([
      lane.terms,
      includeWaiting ? waitingReviews(lane).map(reviewKey).toSorted() : null,
    ])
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
 * @param {{actor:string,hours?:number,scope?:string,includeWaiting?:boolean,reviewKeys?:string[]}} command - Who gives it, and for how long */
export const grantStanding = async (
  ctx,
  p,
  lane,
  { actor, hours, scope, includeWaiting = false, reviewKeys }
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
  const coverage = await grantCoverage(ctx, lane, policy, {
    actor,
    includeWaiting,
    reviewKeys,
  });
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
    ...coverage,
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
    const key = reviewKey(part);
    if (grant.excluded?.includes(key)) {
      return 'This review was excluded from the grant.';
    }
    if (!(grant.since <= part.reviewedAt || grant.covered?.includes(key))) {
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

/** After this long a person is asked too, because a check may never report. */
const ASK_AFTER_MS = 30 * MINUTE_MS;

/** @param {Entry} entry - Queue entry
 * @returns {boolean} Whether its standing approval waits for checks */
export const waitsForChecks = ({ reason }) =>
  Boolean(reason?.startsWith(waits));

/** @param {Entry} entry - Work that waits for checks
 * @param {number} now - Current time
 * @returns {boolean} Whether a person should hear of it by now */
export const waitedLong = ({ checksWait }, now) =>
  Boolean(checksWait) && now - Number(checksWait?.since) >= ASK_AFTER_MS;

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
    const reason = await decisionRefusal(ctx, lane, item);
    if (reason) {
      item.unproven = item.candidate;
      item.reason = `The standing approval does not apply. ${reason}`;
      found = true;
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
  const reason = await reviewDecisionReason(ctx, lane, entry);
  if (reason) {
    entry.unproven = entry.candidate;
    entry.reason = `The standing approval does not apply. ${reason}`;
  }
  return Boolean(reason);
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
    ? `Waiting for successful GitHub checks: ${selected?.join(', ')}`
    : `${waits} ${candidate}`;
  let reason = waiting;
  let refused = false;
  try {
    const ready = await checkReader(ctx, project, lane.base);
    const passed = await ready(candidate, named, selected);
    if (passed) {
      for (const item of items) {
        if (item.reason?.startsWith('Waiting for successful GitHub checks')) {
          delete item.reason;
        }
      }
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
  if (!granted.length && !explicit) {
    // Nothing waits any more once the grant ended or a person approved.
    for (const item of units) {
      if (item.reason?.startsWith(waits)) {
        delete item.reason;
      }
    }
    return false;
  }
  const refusedByHistory = await refuseHistory(ctx, lane, granted);
  if (refusedByHistory) {
    return true;
  }
  const { candidate = '' } = landingTip(lane, entry);
  return holdChecks(ctx, project, {
    lane,
    candidate,
    items: granted.length ? granted : units,
    named: granted.length > 0,
    selected,
  });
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
