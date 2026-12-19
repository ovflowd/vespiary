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

export const ACTIVITY_LIMIT = 30;
const WINDOW_SIZE = 100;

/** @typedef {{ events: LiveEvent[], next: string | null }} ActivityPage */
/** @typedef {ActivityPage & { pending: LiveEvent[], count: number, fresh: Set<number> }} Feed */

/** @type {Feed} */
export const emptyFeed = {
  events: [],
  next: null,
  pending: [],
  count: 0,
  fresh: new Set(),
};

/**
 * Restore the history cursor at the first discarded boundary.
 * @param {Feed} feed - Loaded history and buffered arrivals
 * @returns {Feed} The newest window
 */
export const resumeFeed = feed => {
  const all = mergeActivity(feed.events, feed.pending);
  const events = all.slice(0, WINDOW_SIZE);
  const fresh = new Set([
    ...feed.fresh,
    ...feed.pending.map(event => event.id),
  ]);
  return {
    ...emptyFeed,
    events,
    next: all.length > WINDOW_SIZE ? String(events.at(-1)?.id) : feed.next,
    fresh: new Set(
      events.filter(event => fresh.has(event.id)).map(event => event.id)
    ),
  };
};

/**
 * Freeze the visible rows while reading, even when a new event would
 * change the grouping of existing rows.
 * @param {Feed} feed - Current window
 * @param {LiveEvent} event - Stream arrival
 * @param {boolean} reading - Scrolled away from the head
 * @returns {Feed} Updated window
 */
export const receiveActivity = (feed, event, reading) => {
  if (event.id <= (feed.pending[0]?.id ?? feed.events[0]?.id ?? 0)) {
    return feed;
  }
  const pending = [event, ...feed.pending].slice(0, WINDOW_SIZE);
  const updated = { ...feed, pending, count: feed.count + 1 };
  return reading ? updated : resumeFeed(updated);
};

/**
 * Fold adjacent steps before counting distinct jobs by minute and outcome.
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

  /** @type {Map<string, { first: (typeof runs)[number], jobs: Set<string> }>} */
  const bursts = new Map();
  return runs.map(run => {
    const line = run.lines[0];
    const event = run.events[0];
    if (!event || !line?.group?.startsWith('job:')) {
      return { run };
    }
    const key = `${Math.floor(event.at / 60_000)}:${line.step}`;
    const burst = bursts.get(key) ?? { first: run, jobs: new Set() };
    burst.jobs.add(line.group);
    bursts.set(key, burst);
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

    if (burst && burst.jobs.size > 5) {
      if (burst.first === row) {
        entries.push({
          key: newest.id,
          at: newest.at,
          kind: latest.kind,
          label: `${burst.jobs.size} jobs ${latest.step}`,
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
 * @returns {LiveEvent[]} All loaded events
 */
export const mergeActivity = (recent, live) => {
  const byId = new Map(
    [...recent, ...live]
      .filter(event => ACTIVITY_TYPES.includes(event.type))
      .map(event => [event.id, event])
  );

  return [...byId.values()].toSorted((a, b) => b.id - a.id);
};
