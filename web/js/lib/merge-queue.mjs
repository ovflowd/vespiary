import { plainReason } from './merge-reasons.mjs';

/** @param {any} e - Queue entry */
const rank = e => (pending(e) ? Number(queued(e)) : 2);
/** Members of a batch are being tested, unlike speculative candidates.
 * @param {any} e - Queue entry */
export const queued = e =>
  e.state === 'waiting' || Boolean(e.stackedOn && !e.leader);
/** @param {any} entry - Queue entry */
export const pending = entry =>
  ![
    'removed',
    'retired',
    'superseded',
    'failed',
    'landed',
    'landed-equivalent',
  ].includes(entry.state);

/** Keep the running entry first even when waiting work has higher priority.
 * @param {any[]} lanes - Daemon queues */
export function mergeEntries(lanes = []) {
  return lanes.flatMap(lane => {
    const entries = /** @type {any[]} */ (lane.entries).filter(
      e => !['removed', 'retired', 'superseded'].includes(e.state)
    );
    return entries
      .toSorted((a, b) => rank(a) - rank(b))
      .map((e, index) => ({
        ...e,
        position: pending(e) ? index + 1 : null,
        paused: lane.paused,
        target: lane.base,
        commitRoot: lane.commitRoot,
      }));
  });
}
/** @param {{id:string,target:string}} e - Queue entry
 * @returns {string} Link that opens the entry's tab and page */
export const entryLink = ({ id, target }) =>
  `#/queue?view=merge&entry=${encodeURIComponent(id)}&base=${encodeURIComponent(target)}`;

/** @param {any} e - Entry with position */
export function mergeBadge(e) {
  if (!e) {
    return null;
  }
  const link = entryLink(e);
  const state = e.state;
  if (state === 'landed' || state === 'landed-equivalent') {
    return {
      label: `Landed ${e.candidate.slice(0, 8)}`,
      title: e.candidate,
      link: e.commitRoot ? e.commitRoot + e.candidate : link,
    };
  }
  if (state === 'failed') {
    return { label: 'Merge failed', title: plainReason(e.reason), link };
  }
  if (e.queuedBehind) {
    return { label: e.status, title: e.status, link };
  }
  if (state === 'landing') {
    return { label: 'Landing', title: `Updating ${e.target}`, link };
  }
  const waits = /** @type {Record<string,string>} */ ({
    'needs decision': 'Needs approval',
    checking: 'Waiting for checks',
    rebasing: 'Waiting for integration',
    repairing: 'Repairing failed checks',
    waiting: e.depends?.length
      ? `Waiting for ${e.depends.join(', ')}`
      : `Waiting for a turn on ${e.target}`,
  })[state];
  return {
    label: `Merge queue #${e.position}`,
    title: `${state} · ${e.paused ? 'Queue paused' : waits}`,
    link,
  };
}

/** @param {any} e - Reviewed work
 * @param {any} lane - Project grant */
export function approval(e, lane) {
  if (
    e.approved &&
    e.approvedBase === e.base &&
    e.approvedHead === e.candidate
  ) {
    return 'Approved';
  }
  if (e.state === 'landed-equivalent') {
    return 'Already landed';
  }
  if (e.state === 'landed' || e.state === 'landing') {
    return 'Authorized';
  }
  if (e.state === 'needs decision') {
    return 'Needs approval';
  }
  if (
    lane.grant?.until > Date.now() &&
    lane.grant.since <= e.reviewedAt &&
    lane.grant.actor !== e.author &&
    lane.grant.actor !== e.requester
  ) {
    return 'Standing';
  }
  return 'Pending';
}

/** @param {any} e - Queue entry
 * @returns {string[]} Batch and repair progress for people */
export function progress(e) {
  const others = e.batchWith?.length;
  const gate = e.gate;
  return [
    others && `Lands with ${others} other${others === 1 ? '' : 's'}`,
    gate?.attempts &&
      `Check repair ${gate.attempts}${gate.limit ? ` of ${gate.limit}` : ''}`,
  ].filter(Boolean);
}

/** @param {{diff?:string,hunks:unknown[]}} report - Conflict evidence */
export const repairText = report =>
  report.diff || JSON.stringify(report.hunks, null, 2);

/**
 * Totals for the queue badges, counting unfinished merges apart from failures.
 *
 * @param {Record<string,number>} [jobs] - Job totals by state
 * @param {any[]} [lanes] - Visible merge lanes
 */
export function queueCounts(jobs = {}, lanes = []) {
  const active = (jobs.queued ?? 0) + (jobs.running ?? 0) + (jobs.leased ?? 0);
  const unfinished = lanes.flatMap(lane =>
    /** @type {any[]} */ (lane.entries)
      .filter(pending)
      .map(entry => lane.paused || entry.state === 'needs decision')
  );
  const waiting = unfinished.length;
  const failed = lanes
    .flatMap(lane => lane.entries)
    .filter(entry => entry.state === 'failed').length;
  const attention = unfinished.includes(true);
  const calm = attention ? 'warn' : 'neutral';
  return {
    active,
    waiting,
    failed,
    tone: failed ? 'danger' : calm,
    mergeText:
      waiting || failed ? `${waiting} waiting to merge, ${failed} failed` : '',
  };
}

/**
 * The Queue page's tabs with their live counts.
 *
 * @param {Record<string,number>|undefined} jobs - Job totals by state
 * @param {any[]|undefined} lanes - Merge lanes
 * @param {boolean} admin - Whether the merge view is available
 */
export function queueViews(jobs, lanes, admin) {
  const { active, waiting } = queueCounts(jobs, lanes);
  const views = [
    { id: 'active', label: 'Active', icon: 'play', count: active },
    { id: 'history', label: 'History', icon: 'history' },
  ];
  if (admin) {
    views.push({
      id: 'merge',
      label: 'Merge queue',
      icon: 'git-merge',
      count: waiting,
    });
  }
  return views;
}
