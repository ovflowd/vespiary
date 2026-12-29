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

/** Use older timestamps only when they describe this transition.
 * @param {any} entry - Merge queue entry, possibly from an older server
 * @param {number} [recordedAt] - Timestamp from the retirement audit record
 * @returns {{at?:number,event?:string,reviewed:boolean}} Time and its meaning */
export function mergeRowTime(entry, recordedAt) {
  const { state, stateAt, failedAt, finishedAt, reviewedAt } = entry;
  const landed = state === 'landed' || state === 'landed-equivalent';
  const legacy = state === 'failed' ? failedAt : undefined;
  const event =
    state === 'needs decision' &&
    entry.reason?.startsWith('Waiting for successful GitHub checks')
      ? 'Waiting for required checks since'
      : mergeEvents[state];
  const at =
    stateAt ?? recordedAt ?? legacy ?? (landed ? finishedAt : undefined);
  return typeof at === 'number' && event
    ? { at, event, reviewed: false }
    : { at: reviewedAt, event: 'Reviewed', reviewed: true };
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
  if (event && typeof job.finishedAt === 'number') {
    return { at: job.finishedAt, event };
  }
  if (job.state === 'running' && typeof job.startedAt === 'number') {
    return { at: job.startedAt, event: 'Started' };
  }
  return { at: job.createdAt, event: 'Created' };
}
