import { isDeepStrictEqual } from 'node:util';

import { savePending } from '#services/notification-digests.mjs';
import { inheritedDeliveryKeys } from '#services/notification-history.mjs';
import {
  DIGEST_PENDING,
  digestLine,
  inboxOf,
} from '#services/notifications.mjs';

/** @import {OccurrenceGroups} from '#services/notification-groups.mjs' */
/** @import {Item} from '#services/notification-sources.mjs' */
/** @import {Person, Services} from '#services/types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof inboxOf>>['items'][number]} DigestRow */
/** @typedef {{row:Item, keys:string[], at:number}} DigestGroup */

/** @param {Item} row - An unread occurrence or its headline
 * @returns {boolean} Whether a summary gives the occurrence its own line */
const individualActivity = row =>
  row.activity === 'finished' ||
  (row.kind === 'activity' && row.initiallyRead !== undefined);

/**
 * Track each eligible occurrence so clearing it also retires its timestamp.
 * @param {DigestRow[]} items - Group headlines in inbox order
 * @param {OccurrenceGroups} occurrenceGroups - Visible occurrences by headline
 * @param {{seen:Set<string>, waiting:Record<string,number>|undefined, now:number,
 * eligible:(row:Item)=>boolean}} options - Current channel and saved pending state
 * @returns {{groups:DigestGroup[],queue:Record<string,number>}} Group deadlines and live occurrence timestamps
 */
const pendingGroups = (
  items,
  occurrenceGroups,
  { seen, waiting, now, eligible }
) => {
  /** @type {Record<string,number>} */
  const queue = {};
  /** @type {DigestGroup[]} */
  const groups = [];
  for (const row of items) {
    /** @type {Map<string,DigestGroup>} */
    const shared = new Map();
    for (const { row: occurrence, unread } of occurrenceGroups.get(row.key) ??
      []) {
      if (!unread || seen.has(occurrence.key) || !eligible(occurrence)) {
        continue;
      }
      const at = waiting?.[occurrence.key] ?? Math.min(now, occurrence.at);
      queue[occurrence.key] = at;
      // Only occurrences with the same destination link and text share a line.
      const identity = individualActivity(occurrence)
        ? occurrence.key
        : JSON.stringify([occurrence.path, digestLine(occurrence)]);
      const group = shared.get(identity);
      if (group) {
        group.keys.push(occurrence.key);
        group.at = Math.min(group.at, at);
      } else {
        const entry = { row: occurrence, keys: [occurrence.key], at };
        shared.set(identity, entry);
        groups.push(entry);
      }
    }
  }
  return { groups, queue };
};

/**
 * Save the scoped, unread occurrences before looking for a live transport.
 * @param {Services} services - Inbox and digest state
 * @param {Person} person - Current recipient
 * @param {{id:string,now:number,eligible:(row:Item)=>boolean}} options - Subscription and its filters
 * @returns {Promise<{groups:DigestGroup[],queue:Record<string,number>,
 * projectIds:string[]|null,lastSent:unknown}>} Pending groups, scope and delivery history
 */
export const collectPending = async (
  services,
  person,
  { id, now, eligible }
) => {
  const [history, waiting, lastSent] = await Promise.all([
    services.digestHistory.snapshot(id),
    services.kv.get(DIGEST_PENDING, id),
    services.kv.get('notification-last-sent', id),
  ]);
  /** @type {OccurrenceGroups} */
  const occurrenceGroups = new Map();
  const { items, projectIds } = await inboxOf(services, person, now, {
    // Apply the channel's batch limit after sorting by the saved deadlines.
    limit: Infinity,
    pending: waiting,
    occurrenceGroups,
  });
  const inherited = inheritedDeliveryKeys(occurrenceGroups, history);
  if (inherited.length) {
    await services.kv.transaction(() =>
      services.digestHistory.remember(id, inherited)
    );
    for (const key of inherited) {
      history.seen.add(key);
    }
  }
  const { groups, queue } = pendingGroups(items, occurrenceGroups, {
    seen: history.seen,
    waiting,
    now,
    eligible,
  });
  if (!isDeepStrictEqual(waiting ?? {}, queue)) {
    await savePending(services, id, queue);
  }
  return { groups, queue, projectIds, lastSent };
};
