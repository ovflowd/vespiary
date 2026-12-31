import { missingCheckReason } from './check-reports.mjs';
import { QUEUE_NAMESPACE } from './constants.mjs';
import { group } from './summary.mjs';

/** @import {LaneContext,Entry,Lane} from './types.d.ts' */
/** @typedef {{kind:string,projectId:string,base:string,laneKey?:string}} CheckIssue */

// Alerts about a required check that never reported on a merge candidate.

const missingCheckKind = 'merge.missing-check';
const inactiveCheckIncidents = 'merge.inactive-check-incident';

/** @param {Entry} entry - Current work
 * @returns {boolean} Whether a missing report still holds the queue entry */
const missingCheck = entry =>
  entry.checksWait?.missingAt !== undefined && group(entry) === 'Landing';

/** @param {Entry|undefined} entry - Current waiter
 * @returns {number|undefined} Time of the last complete missing report */
const missingObservedAt = entry => entry?.checksWait?.missingAt;

/** One alert covers all candidates waiting for workflows on this branch.
 * @param {LaneContext} ctx - Daemon
 * @param {Entry[]} prior - Persisted entries before applying new terms
 * @param {Lane} lane - New queue */
export async function checkIncident(ctx, prior, lane) {
  const { eventsLog, kv } = ctx.services;
  const missing = lane.entries.find(missingCheck);
  const before = prior.find(missingCheck);
  const reason = retainMissingReason(missing, before);
  const key = JSON.stringify([lane.project, lane.base]);
  if (
    missing?.id === before?.id &&
    (!reason || (before && reason === missingCheckReason(before)))
  ) {
    if (!reason || missingObservedAt(missing) === missingObservedAt(before)) {
      return;
    }
    // A re-enabled lane can still hold the candidate its old alert named.
    const inactive = await kv.get(inactiveCheckIncidents, lane.key);
    const legacy = await kv.get(inactiveCheckIncidents, key);
    if (!inactive && !legacy) {
      return;
    }
  }
  const issue = {
    kind: missingCheckKind,
    projectId: lane.project,
    base: lane.base,
  };
  if (before) {
    await eventsLog.endAlerts(
      issue,
      missing
        ? 'The missing check wait changed'
        : 'No candidate waits for a missing check'
    );
  }
  if (reason) {
    await kv.delete(inactiveCheckIncidents, lane.key);
    await kv.delete(inactiveCheckIncidents, key);
    await eventsLog.append('alert', {
      subject: { kind: 'project', id: lane.project },
      data: {
        ...issue,
        laneKey: lane.key,
        level: 'warn',
        alertTitle: 'Required check missing on a merge candidate',
        text: `${lane.name}/${lane.base} ${reason}`,
      },
    });
  }
}

/** Older waits stored the observation on the entry's display reason.
 * @param {Entry|undefined} missing - Current waiter
 * @param {Entry|undefined} before - Previous waiter
 * @returns {string|undefined} Complete observation for the current candidate */
function retainMissingReason(missing, before) {
  const reason = missing && missingCheckReason(missing);
  if (
    !reason &&
    missing?.checksWait &&
    before &&
    missing.id === before.id &&
    missing.checksWait.candidate === before.checksWait?.candidate
  ) {
    missing.checksWait.missingReason = missingCheckReason(before);
    return missing.checksWait.missingReason;
  }
  return reason;
}

/** Close missing-check incidents for lanes the worker no longer visits.
 * @param {LaneContext} ctx - Daemon
 * @param {Map<string,Map<string,string>|undefined>} active - Effective target keys, unknown if settings could not be read
 * @param {AbortSignal} [signal] - Ends the pass */
export async function closeInactiveCheckIncidents(ctx, active, signal) {
  const { eventsLog } = ctx.services;
  let before;
  for (;;) {
    if (signal?.aborted) {
      return;
    }
    const page = await eventsLog.recent({ alerts: 'open', before });
    if (!page.length) {
      return;
    }
    before = page.at(-1)?.id;
    for (const { data } of page) {
      const { kind, projectId, base, laneKey } = data;
      if (
        kind !== missingCheckKind ||
        typeof projectId !== 'string' ||
        typeof base !== 'string'
      ) {
        continue;
      }
      const bases = active.get(projectId);
      if (!bases && active.has(projectId)) {
        continue;
      }
      await closeInactiveCheckIncident(
        ctx,
        {
          kind,
          projectId,
          base,
          laneKey: typeof laneKey === 'string' ? laneKey : undefined,
        },
        bases
      );
    }
  }
}

/** Resolve the report against the lane for this repository and target.
 * @param {LaneContext} ctx - Daemon
 * @param {CheckIssue} issue - Alert about one missing report
 * @param {Map<string,string>|undefined} bases - Effective lanes if the project still exists */
async function closeInactiveCheckIncident(ctx, issue, bases) {
  const { eventsLog, kv } = ctx.services;
  const key = bases?.get(issue.base);
  if (key && key === issue.laneKey) {
    return;
  }
  if (key && !issue.laneKey) {
    // Older alerts named only the branch. Keep them if the current repository
    // still has a candidate waiting for a missing check.
    /** @type {Lane|undefined} */
    const lane = await kv.get(QUEUE_NAMESPACE, key);
    if (lane?.entries.some(missingCheck)) {
      return;
    }
  }
  await kv.transaction(async () => {
    const ended = await eventsLog.endAlerts(
      issue,
      'The merge queue target is inactive'
    );
    if (ended && bases) {
      const incident =
        issue.laneKey ?? JSON.stringify([issue.projectId, issue.base]);
      await kv.set(inactiveCheckIncidents, incident, true);
    }
  });
}
