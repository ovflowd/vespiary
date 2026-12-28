import { MINUTE_MS } from '#core/constants.mjs';
import { conflict, forbidden, isVespiaryError } from '#core/errors.mjs';
import { onOneLine } from '#core/text.mjs';
import { digestRules } from '#services/landing-rules.mjs';

import { checkReader } from '../required-reader.mjs';
import {
  holdsRight,
  NEEDS_OWNER,
  rulesFor,
  tally,
  turnedDownBy,
} from './approvals.mjs';
import { landingTip, landingUnits } from './batch.mjs';
import { forgetApprovals, givenOn, ofThisVersion } from './entry-approvals.mjs';
import { ApprovalEnded, takeBack } from './landing-approval.mjs';
import { policyFor } from './policy.mjs';
import { transient } from './retry.mjs';
import { failureText } from './summary.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane,QueuePosition} from './types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof policyFor>>} Rules */

/** Give a standing approval, which counts from now on.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Its queue
 * @param {{actor:string,hours?:number,passkey?:string}} command - Who gives it, for how long and with which passkey */
export const grantStanding = async (
  ctx,
  p,
  lane,
  { actor, hours, passkey }
) => {
  const { approvalMode, approvalHours } = await policyFor(ctx, p);
  if (approvalMode !== 'standing') {
    throw conflict('Select standing approval in merge queue settings first');
  }
  const held = await holdsRight(ctx, lane, actor);
  if (!held) {
    throw forbidden(NEEDS_OWNER);
  }
  const since = ctx.clock.now();
  const length = Math.min(hours ?? approvalHours, approvalHours);
  const rules = await rulesFor(ctx, lane);
  lane.grant = {
    actor,
    since,
    until: since + length * 3600000,
    passkey,
    rules: digestRules(rules),
  };
};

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

export const TURNED_DOWN =
  'The standing approval does not apply: a request to land this work was answered without approving it';

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Protected branch
 * @param {Entry[]} granted - Work that would land on the standing approval
 * @returns {Promise<boolean>} Whether somebody turned one of them down, which
 * ends the standing approval for that work */
const refuseTurnedDown = async (ctx, lane, granted) => {
  let found = false;
  for (const item of granted) {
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

/** A standing approval lands only a commit that passed the required checks of
 * the host, whatever `waitForRequiredCI` says: for a batch the tip, which is
 * what gets pushed. The work waits while the host has no answer yet. Where the
 * host can give none, the standing approval does not apply to this candidate,
 * so that a person is asked. Nor does it apply to work somebody turned down.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {QueuePosition} work - Leader of a batch, or single entry
 * @param {Rules} policy - Queue requirements
 * @returns {Promise<boolean>} Whether it must not land now */
export async function holdGranted(ctx, project, { lane, entry }, policy) {
  const now = ctx.clock.now();
  const units = landingUnits(lane, entry);
  const granted = await restingOnGrant(ctx, { lane, units }, policy);
  if (!granted.length) {
    // Nothing waits any more once the grant ended or a person approved.
    for (const item of units) {
      if (item.reason?.startsWith(waits)) {
        delete item.reason;
      }
    }
    return false;
  }
  const turned = await refuseTurnedDown(ctx, lane, granted);
  if (turned) {
    return true;
  }
  const { candidate = '' } = landingTip(lane, entry);
  const waiting = `${waits} ${candidate}`;
  let reason = waiting;
  let refused = false;
  try {
    const ready = await checkReader(ctx, project, lane.base);
    const passed = await ready(candidate, true);
    if (passed) {
      return false;
    }
  } catch (error) {
    refused = !transient(error);
    // It can quote the name of a check, which the host chose.
    const why = onOneLine(failureText(error));
    reason = refused
      ? `The standing approval does not apply, so a person has to approve this. ${why}`
      : `${waiting}. ${why}`;
  }
  for (const item of granted) {
    item.reason = reason;
    if (refused) {
      item.unproven = item.candidate;
    } else if (item.checksWait?.candidate !== candidate) {
      item.checksWait = { candidate, since: now };
    }
  }
  return true;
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
  const carried = landingUnits(lane, leader).flatMap(item =>
    ofThisVersion(item)
      .filter(approval => !givenOn(item, approval))
      .map(({ by }) => ({ item, by }))
  );
  if (!carried.length) {
    return ready(entry.candidate ?? '');
  }
  try {
    return await ready(entry.candidate ?? '', true);
  } catch (error) {
    if (!isVespiaryError(error) || error.details !== 'no-required-checks') {
      throw error;
    }
    for (const { item, by } of carried) {
      forgetApprovals(item, [by]);
    }
    if (leader.state === 'landing') {
      takeBack(lane, leader);
      throw new ApprovalEnded();
    }
    return false;
  }
}
