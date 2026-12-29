import { MINUTE_MS } from '#core/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { onOneLine } from '#core/text.mjs';
import { authorityRevision } from '#services/landing-revisions.mjs';
import { digestRules } from '#services/landing-rules.mjs';

import { NoRequiredChecks } from '../required-ci.mjs';
import { checkReader } from '../required-reader.mjs';
import { turnedOn } from './alerts.mjs';
import {
  holdsRight,
  NEEDS_OWNER,
  rulesFor,
  tally,
  turnedDownBy,
} from './approvals.mjs';
import { landingTip, landingUnits } from './batch.mjs';
import { forgetApprovals, givenOn, ofThisVersion } from './entry-approvals.mjs';
import { carried, restsOnGrant, reviewKey } from './grant-cover.mjs';
import { ApprovalEnded, takeBack } from './landing-approval.mjs';
import { digest, laneFor, policyFor } from './policy.mjs';
import { origins } from './repair-origin.mjs';
import { transient } from './retry.mjs';
import { failureText, group } from './summary.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane,QueuePosition} from './types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof policyFor>>} Rules */

/** @param {Lane} lane - Current queue
 * @returns {string[]} Only active work already in this queue */
const waitingReviews = lane =>
  lane.entries
    .filter(e => ['Waiting', 'Landing'].includes(group(e)) && !e.approved)
    .map(reviewKey)
    .toSorted();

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
      text: `${p.name}/${lane.base} has standing approval with no local checks. Configure merge queue checks or rely on required host checks alone.`,
    },
  });
}

/** Give a standing approval, which counts from now on.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Its queue
 * @param {{actor:string,hours?:number,scope?:string,includeWaiting?:boolean,passkey?:string}} command - Who gives it, for how long, for what they saw and with which passkey */
export const grantStanding = async (
  ctx,
  p,
  lane,
  { actor, hours, scope, includeWaiting = false, passkey }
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
  const rules = await rulesFor(ctx, lane);
  const since = ctx.clock.now();
  const length = Math.min(hours ?? approvalHours, approvalHours);
  lane.grant = {
    actor,
    since,
    passkey,
    rules: digestRules(rules),
    authorityRevision: revision,
    ...(automatic
      ? { automatic: true, until: Number.MAX_SAFE_INTEGER }
      : { until: since + length * 3600000 }),
    ...(includeWaiting && { covered: waitingReviews(lane) }),
  };
  reconsiderSelected(lane);
  await turnedOn(ctx, lane);
};

/** Select landings again under the new grant, keeping their test evidence.
 * @param {Lane} lane - Queue with the replacement grant */
function reconsiderSelected(lane) {
  for (const entry of lane.entries) {
    if (entry.state === 'landing' && restsOnGrant(entry)) {
      takeBack(lane, entry);
    }
  }
}

const waits = 'The standing approval waits for the required checks of';
const waitsForSelected = 'Waiting for successful GitHub checks';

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

export const TURNED_DOWN =
  'The standing approval does not apply: a request to land this work was answered without approving it';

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
    const { all } = await turnedDownBy(ctx, lane, item);
    if (all.length) {
      item.unproven = item.candidate;
      item.reason = TURNED_DOWN;
      found = true;
    }
  }
  return found;
};

/** @param {ModuleContext} ctx - Leader
 * @param {{lane:Lane,units:Entry[]}} work - What one push would land
 * @param {Rules} policy - Queue requirements
 * @returns {Promise<Entry[]>} Those that would land on the standing approval, for want of enough people */
const restingOnGrant = async (ctx, { lane, units }, policy) => {
  /** @type {Entry[]} */
  const granted = [];
  for (const item of lane.grant ? units : []) {
    const { people, needed, covers } = await tally(ctx, lane, item, policy);
    if (people.length < needed && (item.actor ?? covers)) {
      granted.push(item);
    }
  }
  return granted;
};

/** Check every review a grant relies on, including work inside a repair.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested work that would land on a grant
 * @returns {Promise<boolean>} Whether a personal decision is required */
export async function needsReviewDecision(ctx, lane, entry) {
  const parts = new Set([entry, ...carried(lane, entry)]);
  for (const part of parts) {
    const independent = await ctx.services.jobs.independentReview(part);
    if (!independent) {
      entry.unproven = entry.candidate;
      entry.reason =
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
  const waiting = named
    ? `${waits} ${candidate}`
    : `${waitsForSelected}: ${selected?.join(', ')}`;
  let reason = waiting;
  let refused = false;
  try {
    const ready = await checkReader(ctx, project, lane.base);
    const passed = await ready(candidate, named, selected);
    if (passed) {
      for (const item of items) {
        if (item.reason?.startsWith(waitsForSelected)) {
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

/** A grant lands only a commit that passed the required checks of the host,
 * whatever `waitForRequiredCI` says: for a batch the tip, which is what gets
 * pushed. The work waits while the host has no answer yet. Where the host can
 * give none, the grant does not apply to this candidate, so that a person is
 * asked. Nor does it apply to work somebody turned down. Selected checks apply
 * in addition, even to individually approved work.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {QueuePosition} work - Leader of a batch, or single entry
 * @param {Rules} policy - Queue requirements
 * @returns {Promise<boolean>} Whether it must not land now */
export async function holdGranted(ctx, project, { lane, entry }, policy) {
  const units = landingUnits(lane, entry);
  const granted = await restingOnGrant(ctx, { lane, units }, policy);
  if (!granted.length) {
    // Nothing waits any more once the grant ended or a person approved.
    for (const item of units) {
      if (item.reason?.startsWith(waits)) {
        delete item.reason;
      }
    }
  }
  const selected = policy.requiredChecks;
  if (!granted.length && !selected?.length) {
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
  if (policy.checks.length) {
    return ready(entry.candidate ?? '');
  }
  return checkCarried(ready, lane, entry);
}

/** @param {Awaited<ReturnType<typeof checkReader>>} ready - Required CI reader
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate or batch prefix
 * @returns {Promise<boolean>} Whether this candidate may proceed without local checks */
async function checkCarried(ready, lane, entry) {
  // The verdict and final comparison use a copy with the batch tip. Compare
  // each approval with the actual candidate of its own entry.
  const leader = lane.entries.find(item => item.id === entry.id) ?? entry;
  const kept = landingUnits(lane, leader).flatMap(item =>
    ofThisVersion(item)
      .filter(approval => !givenOn(item, approval))
      .map(({ by }) => ({ item, by }))
  );
  if (!kept.length) {
    return ready(entry.candidate ?? '');
  }
  try {
    return await ready(entry.candidate ?? '', true);
  } catch (error) {
    if (!(error instanceof NoRequiredChecks)) {
      throw error;
    }
    for (const { item, by } of kept) {
      forgetApprovals(item, [by]);
    }
    if (leader.state === 'landing') {
      takeBack(lane, leader);
      throw new ApprovalEnded();
    }
    return false;
  }
}
