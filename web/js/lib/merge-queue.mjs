import { plainReason } from './merge-reasons.mjs';

/** @param {any} e - Queue entry */
const rank = e =>
  pending(e) ? Number(e.state === 'waiting' || !!e.stackedOn) : 2;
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

/** @param {{diff?:string,hunks:unknown[]}} report - Conflict evidence */
export const repairText = report =>
  report.diff || JSON.stringify(report.hunks, null, 2);
