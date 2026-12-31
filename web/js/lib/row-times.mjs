/** State labels for the clock tooltip in the merge queue.
 * @type {Record<string, string>} */
const mergeEvents = {
  waiting: 'Queued',
  rebasing: 'Rebuilding since',
  checking: 'Checking since',
  repairing: 'Repairing since',
  'needs decision': 'Waiting for approval since',
  approved: 'Approved',
  landing: 'Landing since',
  failed: 'Failed',
  blocked: 'Blocked since',
  'unknown: verify': 'Waiting for verification since',
  'needs verification': 'Waiting for verification since',
  landed: 'Landed',
  'landed-equivalent': 'Confirmed already on target',
  retired: 'Removed by the queue',
  superseded: 'Replaced',
  removed: 'Removed',
};

const departures = new Set([
  'removed',
  'retired',
  'superseded',
  'landed',
  'landed-equivalent',
]);

/** @param {any} entry - Merge queue entry, possibly from an older server
 * @returns {number|null|undefined} When CI began waiting, null if undated, or undefined if idle */
function checkWait({ state, reason, ciWait, checksWait }) {
  if (!['needs decision', 'approved', 'checking'].includes(state)) {
    return;
  }
  if (ciWait) {
    return ciWait.since;
  }
  if (
    reason?.startsWith('The standing approval waits for the required checks of')
  ) {
    return checksWait?.since ?? null;
  }
  if (
    reason?.startsWith('Waiting for successful GitHub checks') ||
    reason?.startsWith('Waiting for GitHub check reports on') ||
    reason?.startsWith('Required check not reported for ')
  ) {
    return checksWait?.since ?? null;
  }
}

/** @param {any} entry - Merge queue entry
 * @param {number} [recordedAt] - Timestamp from the retirement audit record
 * @returns {number|undefined} Time of the current state transition */
function transitionTime(entry, recordedAt) {
  const { state, stateAt, finishedAt } = entry;
  const landed = state === 'landed' || state === 'landed-equivalent';
  // Older servers could set failedAt during a later retention pass.
  return stateAt ?? recordedAt ?? (landed ? finishedAt : undefined);
}

/** Use older timestamps only when their provenance is clear.
 * @param {any} entry - Merge queue entry, possibly from an older server
 * @param {number} [recordedAt] - Timestamp from the retirement audit record
 * @returns {{at?:number,event?:string,reviewed:boolean}} Time and its meaning */
export function mergeRowTime(entry, recordedAt) {
  const { state, reviewedAt, leftAt } = entry;
  const since = checkWait(entry);
  if (typeof since === 'number') {
    return {
      at: since,
      event: 'Waiting for required checks since',
      reviewed: false,
    };
  }
  if (since === undefined) {
    const at = transitionTime(entry, recordedAt);
    const event = mergeEvents[state];
    if (typeof at === 'number' && event) {
      return { at, event, reviewed: false };
    }
    if (
      departures.has(state) &&
      typeof leftAt === 'number' &&
      !entry.leftAtEstimated
    ) {
      return {
        at: leftAt,
        event: 'Departure time from older queue data',
        reviewed: false,
      };
    }
  }
  return { at: reviewedAt, event: 'Reviewed', reviewed: true };
}

/** @type {Record<string, string>} */
const jobEndEvents = {
  succeeded: 'Finished',
  failed: 'Failed',
  parked: 'Parked',
  cancelled: 'Cancelled',
};

/** @param {any} job - Job list entry
 * @returns {{at?:number,event:string}} The latest known milestone */
export function jobRowTime(job) {
  const event = jobEndEvents[job.state];
  const end =
    job.state === 'cancelled'
      ? (job.cancelledAt ?? job.finishedAt)
      : job.finishedAt;
  if (event && typeof end === 'number') {
    return { at: end, event };
  }
  if (job.state === 'running' && typeof job.startedAt === 'number') {
    return { at: job.startedAt, event: 'Started' };
  }
  return { at: job.createdAt, event: 'Created' };
}
