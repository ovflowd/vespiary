import { z } from 'zod';

import { MINUTE_MS } from '#core/constants.mjs';
import { onOneLine } from '#core/text.mjs';

import { connect } from '../ci/client.mjs';
import { hostDeps } from '../host-deps.mjs';
import {
  hasCheckWaitReason,
  previewHead,
  previewRequirements,
} from './check-reports.mjs';
import { isAside, needsReconciliation } from './edit-entry.mjs';
import { activeWork } from './entry-work.mjs';
import { failureText } from './summary.mjs';

/** @import { Entry, Lane } from './types.d.ts' */
/** @import { Work } from './entry-work.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */

/** @import { Policy } from './retry.mjs' */

/** @param {Entry} entry - Current work
 * @returns {boolean} Whether a single candidate is still in local checks */
const awaitingLocalChecks = entry =>
  !entry.batch &&
  entry.state === 'checking' &&
  entry.checkedHead !== entry.candidate;

/** Discard reports for obsolete candidates and previews whose checks no longer
 * apply. Until local checks finish, a single candidate has only preview reports.
 * @param {Lane} lane - Current queue
 * @param {Policy} policy - Queue requirements */
export function pruneHeadCheck(lane, policy) {
  const owner = lane.entries.find(e => e.id === lane.waitingCheck?.entry);
  if (
    !owner ||
    !observed(lane, owner) ||
    (awaitingLocalChecks(owner) && !previewRequirements(lane, policy))
  ) {
    delete lane.waitingCheck;
  }
}

/** Refresh runner priority immediately before preparing a waiting follower.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {{lane:Lane,entry:Entry}} work - Head and its lane
 * @param {Policy} policy - Queue requirements */
export async function prioritizeHead(ctx, p, { lane, entry }, policy) {
  const check = observed(lane, entry);
  if (
    awaitingLocalChecks(entry) &&
    (check?.sampled === undefined ||
      ctx.clock.now() - check.sampled >= MINUTE_MS)
  ) {
    const previous = lane.waitingCheck;
    await previewHead(ctx, p, { lane, entry }, policy);
    // An unavailable poll leaves the existing report and its sample intact.
    if (lane.waitingCheck !== previous) {
      await updateBacklog(ctx, p, lane, { previous });
    }
  }
}

/** How long a queued required check of the first entry holds back the rest. */
const HEAD_HOLD_MS = 30 * MINUTE_MS;

const count = z.object({ total_count: z.int().nonnegative() });

/** @param {Lane} lane - Current queue
 * @param {Entry} entry - Leader
 * @returns {Lane['waitingCheck']} Observation for the exact prefix under test */
function observed(lane, entry) {
  const { waitingCheck: check } = lane;
  if (
    !check ||
    check.entry !== entry.id ||
    (isAside(entry) && !hasCheckWaitReason(entry)) ||
    !['checking', 'approved', 'needs decision'].includes(entry.state)
  ) {
    return;
  }
  const { batch } = entry;
  const last = batch?.ids[(batch.probe ?? batch.ids.length) - 1];
  const tip = last ? lane.entries.find(e => e.id === last) : entry;
  return tip?.candidate === check.candidate ? check : undefined;
}

/** @param {Lane} lane - Current queue
 * @param {Entry} entry - First entry
 * @param {number} [now] - The time, where a long wait no longer counts: a check
 * that gets no runner must not hold the entries behind for GitHub's day
 * @returns {boolean} Whether a required check is queued */
export const queuedHead = (lane, entry, now) => {
  const check = observed(lane, entry);

  return (
    check?.state === 'queued' &&
    (now === undefined || now - check.since < HEAD_HOLD_MS)
  );
};

/** @param {Lane['waitingCheck']} previous - Last observation
 * @param {NonNullable<Lane['waitingCheck']>} check - Current report
 * @returns {boolean} Whether the same run has stayed queued */
function sameRun(previous, check) {
  return (
    previous?.entry === check.entry &&
    previous.candidate === check.candidate &&
    previous.id === check.id &&
    previous.name === check.name &&
    previous.state === check.state
  );
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Repository
 * @param {Lane} lane - Just polled
 * @param {{previous?:Lane['waitingCheck'],host?:ReturnType<typeof hostDeps>}} options - Last observation and GitHub transport */
export async function updateBacklog(ctx, project, lane, { previous, host }) {
  const check = lane.waitingCheck;
  if (!check || check.state !== 'queued') {
    return;
  }
  const entry = lane.entries.find(e => e.id === check.entry);
  if (!entry || !queuedHead(lane, entry) || isAside(entry) || lane.paused) {
    return;
  }
  const now = ctx.clock.now();
  if (previous && sameRun(previous, check)) {
    check.since = previous.since;
    if (previous.sampled !== undefined && now - previous.sampled < MINUTE_MS) {
      check.sampled = previous.sampled;
      check.backlog = previous.backlog;
      return;
    }
  }
  check.sampled = now;
  try {
    const client = await connect(
      { ...ctx, host: host ?? hostDeps(ctx) },
      project
    );
    const runs = await client.get(
      '/actions/runs?status=queued&per_page=1',
      count
    );
    check.backlog = runs.total_count;
  } catch {
    // Actions access is independent of permission to read required checks.
    delete check.backlog;
  }
}

/** @param {NonNullable<Lane['waitingCheck']>} check - Current report
 * @param {number} now - Server time
 * @returns {string} Observed wait, without implying a position in a runner pool */
function checkText(check, now) {
  const label = `Required check “${check.name}”`;
  if (check.state !== 'queued') {
    return `${label} is ${check.state}`;
  }
  const minutes = Math.max(0, Math.floor((now - check.since) / MINUTE_MS));
  const duration = minutes
    ? `${minutes} minute${minutes === 1 ? '' : 's'}`
    : 'less than a minute';
  const n = check.backlog;
  const backlog =
    n === undefined
      ? 'repository backlog unknown'
      : `${n} workflow run${n === 1 ? '' : 's'} queued in this repository`;
  return `${label} queued for ${duration} · ${backlog}`;
}

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Next work
 * @param {Work|undefined} work - Local worker
 * @param {number} now - Server time
 * @returns {string} What holds the front of the queue */
function describe(lane, e, work, now) {
  if (needsReconciliation(e)) {
    return 'Waiting for a person to verify the landing';
  }
  if ((e.retryAt ?? 0) > now) {
    return e.reason ?? 'Waiting to retry';
  }
  if (isAside(e) && !hasCheckWaitReason(e)) {
    return stage(e);
  }
  if (e.checksWait?.missingAt !== undefined) {
    return (
      e.checksWait.missingReason ??
      e.reason ??
      'Waiting for a required check to report'
    );
  }
  if (work && activeWork(work)) {
    return work.kind === 'checks'
      ? `Local ${work.text.toLowerCase()}`
      : work.text;
  }
  const check = observed(lane, e);
  if (check) {
    return checkText(check, now);
  }
  return stage(e);
}

/** @param {Entry} e - Next work
 * @returns {string} Progress when no worker or check is running */
function stage(e) {
  if (e.ready || e.state === 'landing') {
    return 'Landing';
  }
  if (e.state === 'needs decision') {
    return (
      (hasCheckWaitReason(e) && e.reason) ||
      'Waiting for a person to approve the landing'
    );
  }
  if (e.batch && !e.batch.sealed) {
    return 'Preparing a batch';
  }
  if (e.reason) {
    return e.reason;
  }
  if (e.state === 'checking') {
    return 'Waiting for check results';
  }
  return e.state === 'waiting' ? 'Next to start' : 'Preparing the candidate';
}

/** @param {Lane} lane - Current queue
 * @param {Entry|undefined} next - Next eligible leader
 * @param {Map<string,{work?:Work}>} efforts - Local worker reports
 * @param {number} now - Server time
 * @returns {{id:string,text:string}|undefined} The entry holding the lane */
export function headStatus(lane, next, efforts, now) {
  const entry =
    lane.entries.find(needsReconciliation) ??
    next ??
    lane.entries.find(isAside);
  if (!entry || (lane.paused && !needsReconciliation(entry))) {
    return;
  }
  // The scheduler may reset a speculative follower while passing its parent.
  const work =
    entry.state === 'waiting' ? undefined : efforts.get(entry.id)?.work;
  return {
    id: entry.id,
    text: onOneLine(failureText(describe(lane, entry, work, now))),
  };
}
