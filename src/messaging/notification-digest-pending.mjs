import { isDeepStrictEqual } from 'node:util';

import { savePending } from '#services/notification-digests.mjs';
import {
  DIGEST_PENDING,
  DIGEST_SENT,
  inboxOf,
} from '#services/notifications.mjs';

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
 * @param {Map<string,Item[]>} unreadGroups - Unread occurrences by headline
 * @param {{seen:Set<string>, waiting:Record<string,number>|undefined, now:number,
 * eligible:(row:Item)=>boolean}} options - Current channel and saved pending state
 * @returns {{groups:DigestGroup[],queue:Record<string,number>}} Group deadlines and live occurrence timestamps
 */
const pendingGroups = (
  items,
  unreadGroups,
  { seen, waiting, now, eligible }
) => {
  /** @type {Record<string,number>} */
  const queue = {};
  /** @type {DigestGroup[]} */
  const groups = [];
  for (const row of items) {
    /** @type {DigestGroup | undefined} */
    let shared;
    for (const occurrence of unreadGroups.get(row.key) ?? []) {
      if (seen.has(occurrence.key) || !eligible(occurrence)) {
        continue;
      }
      const at = waiting?.[occurrence.key] ?? Math.min(now, occurrence.at);
      if (individualActivity(occurrence)) {
        queue[occurrence.key] = at;
        groups.push({ row: occurrence, keys: [occurrence.key], at });
        continue;
      }
      const headline =
        shared?.row ?? (individualActivity(row) ? occurrence : row);
      if (!eligible(headline) || seen.has(headline.key)) {
        continue;
      }
      queue[occurrence.key] = at;
      if (!shared) {
        shared = { row: headline, keys: [], at };
        groups.push(shared);
      }
      shared.keys.push(occurrence.key);
      shared.at = Math.min(shared.at, at);
    }
  }
  return { groups, queue };
};

/**
 * Save the scoped, unread occurrences before looking for a live transport.
 * @param {Services} services - Inbox and digest state
 * @param {Person} person - Current recipient
 * @param {{id:string,now:number,eligible:(row:Item)=>boolean}} options - Subscription and its filters
 * @returns {Promise<{groups:DigestGroup[],queue:Record<string,number>,seen:Set<string>,
 * projectIds:string[]|null,lastSent:unknown}>} Pending groups, scope and delivery history
 */
export const collectPending = async (
  services,
  person,
  { id, now, eligible }
) => {
  const [previous, waiting, lastSent] = await Promise.all([
    services.kv.get(DIGEST_SENT, id),
    services.kv.get(DIGEST_PENDING, id),
    services.kv.get('notification-last-sent', id),
  ]);
  /** @type {Map<string,Item[]>} */
  const unreadGroups = new Map();
  const { items, projectIds } = await inboxOf(services, person, now, {
    // Apply the channel's batch limit after sorting by the saved deadlines.
    limit: Infinity,
    pending: waiting,
    unreadGroups,
  });
  const seen = new Set(previous);
  const { groups, queue } = pendingGroups(items, unreadGroups, {
    seen,
    waiting,
    now,
    eligible,
  });
  if (!isDeepStrictEqual(waiting ?? {}, queue)) {
    await savePending(services, id, queue);
  }
  return { groups, queue, seen, projectIds, lastSent };
};
