import { actorOf, headline } from '../../lib/approvals.mjs';

/** @import { LiveEvent } from '../../types.d.ts' */

/**
 * The events the activity feed lists. Orchestrator state changes are left
 * out: a headless orchestrator flips between working and idle on every turn,
 * which would push the job events out of the feed. The orchestrator card shows
 * its state instead.
 */
export const ACTIVITY_TYPES = [
  'job.queued',
  'job.started',
  'job.succeeded',
  'job.failed',
  'job.parked',
  'request.posted',
  'approval.requested',
  'approval.decided',
  'approval.expired',
  'alert',
];

/** Most events shown. */
export const ACTIVITY_LIMIT = 12;

/** How each job event starts its line. */
const JOB_EVENTS = /** @type {Record<string, string>} */ ({
  'job.queued': 'Job queued',
  'job.started': 'Job started',
  'job.succeeded': 'Job finished',
  'job.failed': 'Job failed',
  'job.parked': 'Job parked',
});

/**
 * One line for a job event.
 *
 * @param {LiveEvent} event - A `job.*` event
 * @returns {string} e.g. `Job failed: Fix login (exit 1)`
 */
const describeJob = event => {
  const data = event.data ?? {};
  const reason =
    event.type === 'job.failed' && data.error ? ` (${data.error})` : '';

  return `${JOB_EVENTS[event.type]}: ${data.title ?? event.subject?.id ?? ''}${reason}`;
};

/**
 * One line for an approval event: what was asked, or how it ended and who
 * decided.
 *
 * @param {LiveEvent} event - An `approval.*` event
 * @returns {string} e.g. `Approval K7QF approved by Robin`
 */
const describeApproval = event => {
  const data = event.data ?? {};
  const name = `Approval ${data.ref ?? ''}`;
  if (event.type === 'approval.requested') {
    const what = data.summary ? headline(String(data.summary)) : '';

    return `${name} requested${what ? `: ${what}` : ''}`;
  }

  if (event.type === 'approval.expired') {
    return `${name} expired`;
  }

  const state = data.state === 'cancelled' ? 'withdrawn' : data.state;
  const by = data.by ? ` by ${actorOf(data.by).name}` : '';

  return `${name} ${state ?? 'decided'}${by}`;
};

/**
 * One line of the activity feed for an event.
 *
 * @param {LiveEvent} event - The event
 * @returns {string} What happened
 */
export const describeEvent = event => {
  const data = event.data ?? {};
  switch (event.type) {
    case 'request.posted':
      return `New request${data.title ? `: ${data.title}` : ''}`;
    case 'approval.requested':
    case 'approval.decided':
    case 'approval.expired':
      return describeApproval(event);
    case 'alert':
      return data.text ?? 'Alert';
    default: {
      if (Object.hasOwn(JOB_EVENTS, event.type)) {
        return describeJob(event);
      }

      const subject = event.subject?.id ?? '';

      return `${event.type}${subject ? ` · ${subject}` : ''}`;
    }
  }
};

/**
 * Newest first, each event once and only the feed's types: the recent events
 * loaded on mount and the live ones can overlap.
 *
 * @param {LiveEvent[]} recent - Events loaded on mount
 * @param {LiveEvent[]} live - Events received since
 * @returns {LiveEvent[]} The newest `ACTIVITY_LIMIT` events
 */
export const mergeActivity = (recent, live) => {
  const byId = new Map(
    [...recent, ...live]
      .filter(event => ACTIVITY_TYPES.includes(event.type))
      .map(event => [event.id, event])
  );

  return [...byId.values()]
    .toSorted((a, b) => b.id - a.id)
    .slice(0, ACTIVITY_LIMIT);
};
