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

/** @typedef {{ events: LiveEvent[], count: number, fresh?: number }} Feed */

/** @type {Feed} */
export const emptyFeed = { events: [], count: 0 };

/**
 * Ignore replayed ids and evict the tail even when the reader is scrolled.
 * @param {Feed} feed - Current events
 * @param {LiveEvent} event - Stream arrival
 * @param {boolean} reading - Scrolled away from the head
 * @param {number} limit - Maximum events retained
 * @returns {Feed} Updated feed
 */
export const receiveActivity = (feed, event, reading, limit) => {
  if (event.id <= (feed.events[0]?.id ?? 0)) {
    return feed;
  }
  return {
    events: [event, ...feed.events.slice(0, limit - 1)],
    count: reading ? feed.count + 1 : 0,
    fresh: event.id,
  };
};

/**
 * Fold adjacent steps before grouping consecutive outcomes within a minute.
 * @param {LiveEvent[]} events - Newest first
 * @returns Runs paired with their burst, if any
 */
const groupActivity = events => {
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

  /** @type {{first: (typeof runs)[number], kind:string, at:number, count:number, label:string} | undefined} */
  let burst;
  return runs.map(run => {
    const line = run.lines[0];
    const event = run.events[0];
    if (!event || !line) {
      return { run };
    }
    const kind = line.label;
    if (!burst || burst.kind !== kind || burst.at - event.at >= 60_000) {
      const fallback = line.kind === 'request' ? 'requests opened' : 'alerts';
      const label = line.noun
        ? `${line.noun.toLowerCase()}s ${line.step}`
        : fallback;
      burst = { first: run, kind, at: event.at, count: 0, label };
    }
    burst.count++;
    return { run, burst };
  });
};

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
  /** @type {TimelineEntry[]} */
  const entries = [];
  for (const { run: row, burst } of groupActivity(events)) {
    const { events: run, lines } = row;
    const latest = /** @type {Line} */ (lines[0]);
    const newest = /** @type {LiveEvent} */ (run[0]);
    const folded = run.length > 1;

    if (burst && burst.count >= 3) {
      if (burst.first === row) {
        entries.push({
          key: newest.id,
          at: newest.at,
          kind: latest.kind,
          label: `${burst.count} ${burst.label}`,
          fresh: fresh.has(newest.id),
        });
      }
      continue;
    }
    entries.push({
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
    });
  }
  return entries;
};

/**
 * Newest first, each event once and only the feed's types: the recent events
 * loaded on mount and the live ones can overlap.
 *
 * @param {LiveEvent[]} recent - Events loaded on mount
 * @param {LiveEvent[]} live - Events received since
 * @param {number} limit - Maximum events retained
 * @returns {LiveEvent[]} Latest events
 */
export const mergeActivity = (recent, live, limit) => {
  const byId = new Map(
    [...recent, ...live]
      .filter(event => ACTIVITY_TYPES.includes(event.type))
      .map(event => [event.id, event])
  );

  return [...byId.values()].toSorted((a, b) => b.id - a.id).slice(0, limit);
};
