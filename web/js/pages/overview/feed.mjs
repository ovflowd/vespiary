import { describeEvent } from './event-lines.mjs';

/** @import { LiveEvent, TimelineEntry } from '../../types.d.ts' */
/** @import { Line } from './event-lines.mjs' */

/**
 * The events the activity feed lists. Orchestrator state changes are left
 * out: a headless orchestrator flips between working and idle on every turn,
 * which would push the job events out of the feed. The orchestrator card shows
 * its state instead, and the feed its pauses on a usage limit (alerts).
 */
export const ACTIVITY_TYPES = [
  'job.queued',
  'job.started',
  'job.succeeded',
  'job.failed',
  'job.requeued',
  'job.parked',
  'job.cancelled',
  'request.posted',
  'approval.requested',
  'approval.decided',
  'approval.expired',
  'alert',
];

/**
 * Most events loaded. A job's events fold into one entry, so this is more
 * than the entries shown.
 */
export const ACTIVITY_LIMIT = 40;

/**
 * Most entries shown: about as tall as the orchestrator and running jobs
 * cards beside the feed.
 */
export const ENTRIES_SHOWN = 8;

/**
 * The feed as timeline entries, newest first. Consecutive events of one job
 * (or one approval) fold into one entry that shows its progression, such as
 * `queued → started → finished`, at the time of the latest. An entry is keyed
 * by its latest event, so one that another event joins is a new entry: it
 * animates in at the top and screen readers announce it again.
 *
 * @param {LiveEvent[]} events - Newest first, as `mergeActivity` returns them
 * @param {Set<number>} [fresh] - Ids of events that arrived while the page was
 * open: an entry whose latest event is one of them animates in
 * @returns {TimelineEntry[]} The entries
 */
export const activityTimeline = (events, fresh = new Set()) => {
  /** @type {{ group: string | null, events: LiveEvent[], lines: Line[] }[]} */
  const runs = [];

  for (const event of events) {
    const line = describeEvent(event);
    const last = runs.at(-1);
    if (line.group && last?.group === line.group) {
      last.events.push(event);
      last.lines.push(line);
    } else {
      runs.push({ group: line.group, events: [event], lines: [line] });
    }
  }

  return runs.map(({ events: run, lines }) => {
    const latest = /** @type {Line} */ (lines[0]);
    const newest = /** @type {LiveEvent} */ (run[0]);
    const folded = run.length > 1;

    return {
      key: newest.id,
      at: newest.at,
      kind: latest.kind,
      label: folded ? (latest.noun ?? latest.label) : latest.label,
      text: lines.find(line => line.text)?.text ?? latest.name,
      href: latest.href,
      note: latest.note,
      steps: run
        .map((event, index) => ({
          key: event.id,
          at: event.at,
          kind: /** @type {Line} */ (lines[index]).kind,
          label: /** @type {Line} */ (lines[index]).step,
          note: lines[index]?.note,
        }))
        .toReversed(),
      fresh: fresh.has(newest.id),
    };
  });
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
