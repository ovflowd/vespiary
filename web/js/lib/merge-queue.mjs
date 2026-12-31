import { clock, plural } from './format.mjs';
import { plainReason } from './merge-reasons.mjs';

/**
 * @param {any} e - Queue entry
 * @returns {number} A sort priority that puts running work ahead of queued work and finished records.
 */
const rank = e => (pending(e) ? Number(queued(e)) : 2);
/** Members of a batch are being tested, unlike speculative candidates.
 * @param {any} e - Queue entry
 * @returns {boolean} Whether the entry is waiting or stacked behind another entry.
 */
export const queued = e =>
  e.state === 'waiting' || Boolean(e.stackedOn && !e.leader);
/**
 * @param {any} entry - Queue entry
 * @returns {boolean} Whether the entry has yet to reach a terminal state.
 */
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
 * @template {{state: string, id?: string, category?: string}} T
 * @param {{entries: T[], base: string, paused?: boolean, commitRoot?: string}[]} lanes - Daemon queues
 * @returns {(T & {position: number | null, paused: boolean | undefined, target: string, commitRoot: string | undefined})[]} Active lane entries in display order with their queue positions.
 */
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

/**
 * @param {any} e - Entry with position
 * @returns {{ label: string; title: any; link: any } | { label: any; title: any; link: string } | null} The merge badge text, tooltip, and link, or null when there is no badge.
 */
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

/** @param {any} e - Work that lands or landed
 * @returns {string} What let it */
const authorized = ({ actor }) =>
  actor === 'orchestrator'
    ? 'Approved by the orchestrator'
    : 'Landing authorized';

/** The landing decision, named so it cannot be read as the review's verdict.
 * The status already says when one is missing.
 * @param {any} e - Reviewed work
 * @param {any} lane - Project grant
 * @returns {string} The decision, or nothing without one */
export function approval(e, lane) {
  if (
    e.ready ||
    (e.approved && e.approvedBase === e.base && e.approvedHead === e.candidate)
  ) {
    return 'Landing approved';
  }
  if (e.state === 'landed-equivalent') {
    return 'Already landed';
  }
  if (e.state === 'landed' || e.state === 'landing') {
    return authorized(e);
  }
  if (
    !(e.unproven && e.unproven === e.candidate) &&
    lane.grant?.until > Date.now() &&
    lane.grant.since <= e.reviewedAt &&
    ![e.author, e.requester, ...(e.people ?? [])].includes(lane.grant.actor)
  ) {
    return 'Standing landing approval';
  }
  return '';
}

/** @param {any} e - Open entry
 * @returns {string} How much of the change the target already holds */
export const mostlyLanded = ({ overlap, target }) =>
  overlap
    ? `Mostly on ${target}: ${overlap.contained} of ${overlap.files} files. Remove it if nothing is missing.`
    : '';

/** @param {any} e - Queue entry
 * @returns {string} Who else lands with it */
export const company = ({ batchWith }) =>
  batchWith?.length
    ? `Lands with ${batchWith.length} other${batchWith.length === 1 ? '' : 's'}`
    : '';

const MINUTE = 60000;

/** @param {number} ms - How long a job runs
 * @returns {string} In full minutes, or nothing in the first one */
const minutes = ms => {
  const total = Math.floor(ms / MINUTE);
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return [hours && `${hours} h`, rest && `${rest} min`]
    .filter(Boolean)
    .join(' ');
};

/** @param {{text:string,since?:number}} work - Job behind an entry
 * @param {number} now - Current time
 * @returns {string} What it is and how far it got */
export const workText = ({ text, since }, now) =>
  [text, since !== undefined && minutes(now - since)]
    .filter(Boolean)
    .join(', ');

/** @param {any} e - Queue entry
 * @param {number} now - Current time
 * @returns {string} Used tries, and when the next one starts */
export const triesText = ({ tries, retryAt }, now) => {
  if (!tries) {
    return '';
  }
  const seconds = Math.ceil((retryAt - now) / 1000);
  const limit = tries.limit ? ` of ${tries.limit}` : '';
  const next = seconds > 0 ? ` · next in ${seconds} s` : '';
  return `Try ${tries.used}${limit}${next}`;
};

/** The states of a job that the queue's active view lists. */
const ACTIVE = ['queued', 'leased', 'running', 'parked'];

/**
 * Jobs that have not ended, as many as the active view lists.
 *
 * @param {Record<string,number>} jobs - Job totals by state
 * @returns {number} Their number
 */
export const activeJobs = jobs =>
  ACTIVE.reduce((sum, state) => sum + (jobs[state] ?? 0), 0);

/**
 * Totals for the queue badges, counting unfinished merges apart from failures.
 *
 * @param {Record<string,number>} [jobs] - Job totals by state
 * @param {any[]} [lanes] - Visible merge lanes
 * @returns {{ active: number; waiting: number; failed: number; tone: string; mergeText: string }} Queue totals, the aggregate merge status, and its visual tone.
 */
export function queueCounts(jobs = {}, lanes = []) {
  const active = activeJobs(jobs);
  const unfinished = lanes.flatMap(lane =>
    /** @type {any[]} */ (lane.entries)
      .filter(entry => pending(entry) && entry.category !== 'Failed')
      .map(entry => lane.paused || entry.state === 'needs decision')
  );
  const waiting = unfinished.length;
  const failed = lanes
    .flatMap(lane => lane.entries)
    .filter(entry => entry.category === 'Failed').length;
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
 * @returns {({ id: string; label: string; icon: string; count: number } | { id: string; label: string; icon: string; count?: undefined })[]} Queue tabs and their counts for the current viewer.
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

/** How far the approvals of a landing are, if there is anything to count.
 * @param {{counted?:{name:string,at?:number,standing?:boolean}[],needed?:number}} view - As the API answers it
 * @returns {string|undefined} E.g. `1 of 2 approvals (Ada, 10:42)` */
export const approvalCount = ({ counted = [], needed }) => {
  if (!needed) {
    return;
  }
  const who = counted.map(({ name, at, standing }) => {
    const when = standing ? 'standing' : at && clock(at);
    return when ? `${name}, ${when}` : name;
  });
  const total = `${counted.length} of ${plural(needed, 'approval')}`;
  return who.length ? `${total} (${who.join('; ')})` : total;
};
