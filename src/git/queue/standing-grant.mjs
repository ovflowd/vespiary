import { MINUTE_MS } from '#core/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { onOneLine } from '#core/text.mjs';
import { authorityRevision } from '#services/landing-revisions.mjs';
import { digestRules } from '#services/landing-rules.mjs';

import {
  MessageCheckFailure,
  NoRequiredChecks,
  RequiredCIFailed,
} from '../required-ci.mjs';
import { checkReader } from '../required-reader.mjs';
import { turnedOn } from './alerts.mjs';
import {
  holdsRight,
  NEEDS_OWNER,
  rulesFor,
  turnedDownBy,
} from './approvals.mjs';
import { landingTip, landingUnits } from './batch.mjs';
import {
  clearCheck,
  clearDefinitiveCheck,
  hasCheckWaitReason,
  holdChecks,
  keepMissingCheckWait,
  observeChecks,
  warnUnseen,
} from './check-reports.mjs';
import { ORCHESTRATOR } from './constants.mjs';
import { declinedAfter, reviewKey } from './declined.mjs';
import { stopItself } from './edit-entry.mjs';
import { forgetApprovals, givenOn, ofThisVersion } from './entry-approvals.mjs';
import { includesReview, restsOnGrant } from './grant-cover.mjs';
import {
  canInclude,
  grantCoverage,
  reviewDecisionReason,
  waitingReviews,
} from './grant-reviews.mjs';
import { ApprovalEnded, takeBack } from './landing-approval.mjs';
import { digest, laneFor, policyFor } from './policy.mjs';
import { failureText } from './summary.mjs';
import { restingOnGrant } from './tally.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {CheckReader} from '../required-reader.mjs' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane,QueuePosition} from './types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof policyFor>>} Rules */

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
 * @param {{actor:string,hours?:number,scope?:string,includeWaiting?:boolean,reviewKeys?:string[],passkey?:string}} command - Who gives it, for how long, for what they saw and with which passkey */
export const grantStanding = async (
  ctx,
  p,
  lane,
  { actor, hours, scope, includeWaiting = false, reviewKeys, passkey }
) => {
  const { policy, terms, basis } = await laneFor(ctx, p, lane.base);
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
  await warnUnseen(ctx, p, lane, requiredChecks);
  await warnNoChecks(ctx, p, lane, checks);
  const rules = await rulesFor(ctx, lane);
  const since = ctx.clock.now();
  const length = Math.min(hours ?? approvalHours, approvalHours);
  lane.grant = {
    actor,
    since,
    passkey,
    rules: digestRules(rules),
    basis,
    authorityRevision: revision,
    ...(automatic
      ? { automatic: true, until: Number.MAX_SAFE_INTEGER }
      : { until: since + length * 3600000 }),
    ...coverage,
  };
  delete lane.grantEnded;
  lane.declined = declinedAfter(lane, coverage);
  reconsiderSelected(lane);
  await turnedOn(ctx, lane);
};

/** Select landings again under the new grant, keeping their test evidence.
 * @param {Lane} lane - Queue with the replacement grant */
function reconsiderSelected(lane) {
  for (const entry of lane.entries) {
    if (
      entry.state === 'landing' &&
      (restsOnGrant(entry) || entry.actor === ORCHESTRATOR)
    ) {
      takeBack(lane, entry);
    }
  }
}

/** After this long a person is asked too, because a check may never report. */
const ASK_AFTER_MS = 30 * MINUTE_MS;

/** @param {Entry} entry - Work that waits for checks
 * @param {number} now - Current time
 * @returns {boolean} Whether a person should hear of it by now */
export const waitedLong = ({ checksWait }, now) =>
  Boolean(checksWait) && now - Number(checksWait?.since) >= ASK_AFTER_MS;

const ANSWERED =
  'a request to land this work was answered without approving it';
const TURNED_DOWN = `The standing approval does not apply: ${ANSWERED}`;
const ORCHESTRATOR_TURNED_DOWN = `The orchestrator may not approve this: ${ANSWERED}`;

/** A no that was taken back no longer says why the entry waits.
 * @param {Entry} entry - Work whose rejection was withdrawn */
export const forgetTurnedDown = entry => {
  const said = [TURNED_DOWN, ORCHESTRATOR_TURNED_DOWN];
  if (said.includes(String(entry.reason))) {
    delete entry.reason;
    delete entry.unproven;
  }
};

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Protected branch
 * @param {Awaited<ReturnType<typeof restingOnGrant>>} resting - Work that would
 * land without enough people
 * @returns {Promise<boolean>} Whether the history of a review or decision
 * requires personal approval */
const refuseHistory = async (ctx, lane, { granted, orchestrated }) => {
  let found = false;
  for (const item of granted) {
    const orchestrator = orchestrated.has(item);
    const required = await needsReviewDecision(ctx, lane, item, orchestrator);
    if (required) {
      found = true;
      continue;
    }
    const { all } = await turnedDownBy(ctx, lane, item);
    if (all.length) {
      item.unproven = item.candidate;
      item.reason = orchestrator ? ORCHESTRATOR_TURNED_DOWN : TURNED_DOWN;
      found = true;
    }
  }
  return found;
};

/** Check every review a grant relies on, including work inside a repair.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested work that would land on a grant
 * @param {boolean} [orchestrator] - Whether the orchestrator's approval would
 * @returns {Promise<boolean>} Whether a personal decision is required */
export async function needsReviewDecision(
  ctx,
  lane,
  entry,
  orchestrator = entry.actor === ORCHESTRATOR
) {
  const found = await reviewDecisionReason(ctx, lane, entry, orchestrator);
  if (found) {
    const refusal = orchestrator
      ? 'The orchestrator may not approve this'
      : 'The standing approval does not apply';
    entry.unproven = entry.candidate;
    entry.reason = found.warning ?? `${refusal}. ${found.reason}`;
  }
  return Boolean(found);
}

/** A grant lands only a commit that passed the required checks of the host,
 * whatever `waitForRequiredCI` says: for a batch the tip, which is what gets
 * pushed. The work waits while the host has no answer yet. Where the host can
 * give none, the grant does not apply to this candidate, so that a person is
 * asked. Nor does it apply to work somebody turned down. Selected checks apply
 * in addition, even to individually approved work.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {QueuePosition & {rebuild?:boolean}} work - Only a single entry still being prepared can start over
 * @param {Rules} policy - Queue requirements
 * @returns {Promise<boolean>} Whether it must not land now */
export async function holdGranted(
  ctx,
  project,
  { lane, entry, rebuild },
  policy
) {
  const units = landingUnits(lane, entry);
  const resting = await restingOnGrant(ctx, { lane, units }, policy);
  const { granted, orchestrator } = resting;
  const selected = policy.requiredChecks;
  const protectedWait = Boolean(entry.checksWait?.protected);
  if (granted.length || selected?.length || protectedWait) {
    const refusedByHistory = await refuseHistory(ctx, lane, resting);
    if (refusedByHistory) {
      return true;
    }
    const { candidate = '' } = landingTip(lane, entry);
    const held = await holdChecks(ctx, project, {
      lane,
      entry,
      candidate,
      items: granted.length ? granted : units,
      rebuild,
      named: granted.length > 0 || protectedWait,
      mandatory: policy.waitForRequiredCI,
      grant: granted.length > 0,
      orchestrator,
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

/** A red base pauses the lane before the candidate's result is acted on.
 * @param {CheckReader} read - Protected CI reader
 * @param {Lane} lane - Current queue
 * @param {string} base - Exact base commit
 * @returns {Promise<boolean>} Whether protected CI passed on the base */
async function baseReady(read, lane, base) {
  try {
    return await read(base);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith('Required CI failed')
    ) {
      stopItself(lane);
      throw conflict(`Base ${error.message}`);
    }
    throw error;
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {string} base - Protected branch
 * @param {{sha?:string,named:boolean,selected?:string[],protectedCI:boolean,advisory?:boolean}} asked - Commit and its checks
 * @returns {Promise<unknown>} What the read threw, nothing if checks passed or still run */
async function hostError(ctx, project, base, asked) {
  const { sha = '', named, selected, ...options } = asked;
  try {
    const ready = await checkReader(ctx, project, base);
    await ready(sha, named, selected, options);
  } catch (error) {
    return error;
  }
}

/** Host checks that hold a landing can refuse saved answers as local ones do.
 * If they fail on the target too, other answers would not help.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {QueuePosition} work - Tested entry outside a batch
 * @param {Rules} policy - Queue requirements
 * @returns {Promise<string|undefined>} Why to rebuild it without saved answers */
export async function refusedRecall(ctx, project, { lane, entry }, policy) {
  if (!entry.repair?.cheap) {
    return;
  }
  const units = [entry];
  const { granted } = await restingOnGrant(ctx, { lane, units }, policy);
  const { waitForRequiredCI: protectedCI, requiredChecks: selected } = policy;
  const named = granted.length > 0;
  if (!named && !protectedCI && !selected?.length) {
    return;
  }
  const asked = { named, selected, protectedCI, sha: entry.candidate };
  const advised = { ...asked, advisory: true };
  const failed = await hostError(ctx, project, lane.base, advised);
  if (!(failed instanceof RequiredCIFailed)) {
    return;
  }
  // Other answers cannot fix a commit message. `retryHostMessages` settles it.
  const verdict = await hostError(ctx, project, lane.base, asked);
  if (verdict instanceof MessageCheckFailure) {
    return;
  }
  const target = { ...advised, sha: entry.base };
  const inherited = await hostError(ctx, project, lane.base, target);
  return inherited instanceof RequiredCIFailed
    ? undefined
    : onOneLine(failureText(failed));
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {QueuePosition} work - Tested candidate and protected branch
 * @param {boolean|RequiredCIFailed} [outcome] - Missing reports or a definitive failure already read
 * @returns {Promise<boolean>}
 * True only when the current candidate has the required positive checks.
 */
export async function ciReady(ctx, project, { lane, entry }, outcome = false) {
  const policy = await policyFor(ctx, project);
  const base = policy.pauseOnRedBase ? entry.base : undefined;
  try {
    if (base || !outcome) {
      const read = await checkReader(ctx, project, lane.base);
      if (base) {
        const green = await baseReady(read, lane, base);
        if (!green) {
          return false;
        }
      }
      if (!outcome) {
        const candidate = entry.candidate ?? '';
        const options = {
          observe: observeChecks(lane, entry, { candidate, clock: ctx.clock }),
        };
        const passed = policy.checks.length
          ? read(candidate, false, undefined, options)
          : checkCarried(read, lane, entry, options);
        // Awaited here, so a failure reaches the catch below.
        const ready = await passed;
        return ready;
      }
    }
  } catch (error) {
    if (
      !clearDefinitiveCheck(lane, entry, error) &&
      !lane.paused &&
      keepMissingCheckWait(entry, ctx.clock)
    ) {
      return false;
    }
    throw error;
  }
  if (outcome instanceof Error) {
    throw outcome;
  }
  return false;
}

/** @param {CheckReader} ready - Required CI reader
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate or batch prefix
 * @param {Parameters<CheckReader>[3]} options - Who hears what the host reported
 * @returns {Promise<boolean>} Whether this candidate may proceed without local checks */
async function checkCarried(ready, lane, entry, options) {
  const { candidate = '' } = entry;
  // The verdict and final comparison use a copy with the batch tip. Compare
  // each approval with the actual candidate of its own entry.
  const leader = lane.entries.find(item => item.id === entry.id) ?? entry;
  const kept = landingUnits(lane, leader).flatMap(item =>
    ofThisVersion(item)
      .filter(approval => !givenOn(item, approval))
      .map(({ by }) => ({ item, by }))
  );
  if (!kept.length) {
    return ready(candidate, false, undefined, options);
  }
  try {
    return await ready(candidate, true, undefined, options);
  } catch (error) {
    if (!(error instanceof NoRequiredChecks)) {
      throw error;
    }
    clearCheck(lane, leader);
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
