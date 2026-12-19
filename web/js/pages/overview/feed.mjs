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

/** @typedef {{ events: LiveEvent[], fresh?: number }} Feed */

/** @type {Feed} */
export const emptyFeed = { events: [] };

/**
 * Ignore replayed ids and evict the tail.
 * @param {Feed} feed - Current events
 * @param {LiveEvent} event - Stream arrival
 * @param {number} limit - Maximum events retained
 * @returns {Feed} Updated feed
 */
export const receiveActivity = (feed, event, limit) => {
  if (event.id <= (feed.events[0]?.id ?? 0)) {
    return feed;
  }
  return {
    events: [event, ...feed.events.slice(0, limit - 1)],
    fresh: event.id,
  };
};

/**
 * Look beyond the visible rows for missing subject titles.
 * @param {LiveEvent[]} events - Newest first
 * @param {Set<number>} [fresh] - Live arrivals
 * @param {number} [rows] - Complete rows that fit in the card
 * @returns {TimelineEntry[]} Visible entries
 */
export const activityTimeline = (
  events,
  fresh = new Set(),
  rows = events.length
) => {
  const lines = events.map(describeEvent);
  return events.slice(0, rows).map(({ id, at }, index) => {
    const line = /** @type {Line} */ (lines[index]);
    const title =
      line.group &&
      lines.find(other => other.group === line.group && other.text)?.text;
    return {
      key: id,
      at,
      kind: line.kind,
      label: line.label,
      text: line.text ?? title ?? line.name,
      href: line.href,
      note: line.note,
      fresh: fresh.has(id),
    };
  });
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
