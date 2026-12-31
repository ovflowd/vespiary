import { isDeepStrictEqual } from 'node:util';

import { MINUTE_MS, NOTIFICATION_TEXT_LIMIT } from '#core/constants.mjs';
import { DECISION_KIND } from '#services/constants.mjs';
import { DECISION_OVERDUE } from '#services/decision-input.mjs';
import { recordBatch, savePending } from '#services/notification-digests.mjs';
import {
  DIGEST_PENDING,
  DIGEST_SENT,
  deliverySchema,
  digestBatch,
  digestLine,
  inboxOf,
} from '#services/notifications.mjs';
import { effectivePermissions } from '#services/permissions.mjs';
import { readableProjects } from '#services/read-scope.mjs';
import { ATTENTION_WARNING_INTERVAL } from '#web/lib/notification-defaults.mjs';

import { decisionTitle } from './approval-notices.mjs';
import { dmOn, guardDispatch, lookupRecipient } from './direct-message.mjs';
import { BODY_LIMITS } from './format.mjs';
import { internalNotifySchema } from './outbox.mjs';
import { privateRuntime } from './personal-channel.mjs';
import { due, frequencyFor, quiet, silent } from './schedule.mjs';
import { marked } from './style.mjs';

/** @import {ChannelRuntime, HubDeps} from './types.d.ts' */
/** @import {DispatchDm} from './direct-message.d.ts' */
/** @import {deliveryPlatforms} from '#services/notifications.mjs' */
/** @import {Item} from '#services/notification-sources.mjs' */
/** @import {Person} from '#services/types.d.ts' */

export { quiet };
export { deliveryStatus, unconfirmedChats } from './personal-channel.mjs';

/** @param {{kind:string,severity:string,activity?:string}} row - Inbox entry
 * @returns {'approvals'|'questions'|'usage'|'failed'|'finished'|'errors'|'warnings'|'progress'|'info'} Its chat category
 */
export const inboxCategory = ({ kind, severity, activity }) => {
  if (kind === 'approval') {
    return 'approvals';
  }
  if (kind === 'request') {
    return 'questions';
  }
  if (activity === 'usage' || kind === 'usage') {
    return 'usage';
  }
  if (activity === 'finished') {
    return 'finished';
  }
  if (kind === 'job') {
    return 'failed';
  }
  if (severity === 'critical') {
    return 'errors';
  }
  if (severity === 'warning') {
    return 'warnings';
  }
  return kind === 'activity' ? 'progress' : 'info';
};

/** Resolve the chat schedule for a category the subscriber chose.
 * @param {ReturnType<HubDeps['hub']['messagingSettings']>} settings - Live rules
 * @param {string} channel - Channel id
 * @param {Parameters<typeof inboxCategory>[0]} row - Inbox entry
 * @returns {string} The effective delivery frequency
 */
const subscriptionFrequency = (settings, channel, row) => {
  const category = inboxCategory(row);
  // Terms keep saved warning rules and need immediate attention by default.
  const fallback =
    settings.progress.level === 'attention' &&
    category === 'warnings' &&
    row.kind !== 'terms'
      ? ATTENTION_WARNING_INTERVAL
      : 'immediate';
  return frequencyFor(settings, { category, fallback }, channel, false);
};

/** @typedef {Awaited<ReturnType<typeof inboxOf>>['items'][number]} DigestRow */
/** @typedef {{row:Item, keys:string[], at:number}} DigestGroup */

/**
 * Open each frequency when a notice is due. Put due groups before any fillers
 * so a count or text limit cannot hand the batch to newer notices.
 * @template {{row:Parameters<typeof inboxCategory>[0],at:number}} T
 * @param {HubDeps} deps - Settings and time
 * @param {string} channel - Channel id
 * @param {T[]} groups - Entries the person chose and has not had
 * @param {number} [interval] - Personal batch interval in milliseconds, omitted for browser push
 * @returns {T[]} A batch in delivery order when one is due
 */
export const scheduled = (deps, channel, groups, interval) => {
  if (silent(deps)) {
    return [];
  }
  const settings = deps.hub.messagingSettings();
  const now = deps.clock.now();
  const ruled = groups.map(group => {
    const { row, at } = group;
    const frequency = subscriptionFrequency(settings, channel, row);
    const ready =
      frequency === 'immediate' ||
      due(deps, {
        frequency,
        createdAt: at,
        message: { category: inboxCategory(row) },
      });
    const personal = interval === undefined || now - at >= interval;
    return { group, frequency, ready, personal };
  });
  const open = new Set(
    ruled
      .filter(item => item.ready && item.frequency !== 'never')
      .map(item => item.frequency)
  );
  const available = ruled.filter(item => open.has(item.frequency));
  if (!available.some(item => item.personal)) {
    return [];
  }
  if (interval !== undefined) {
    available.sort(
      (a, b) =>
        Number(b.personal) - Number(a.personal) ||
        Number(b.ready) - Number(a.ready) ||
        (a.personal ? a.group.at - b.group.at : 0)
    );
  }
  return available.map(item => item.group);
};

/** Apply quiet hours and category restrictions independently.
 * @param {ReturnType<typeof deliverySchema.parse>} prefs - Stored UTC preferences
 * @param {number} [now] - Delivery instant, omitted when planning a batch
 * @returns {(row:{kind:string,severity:string,activity?:string})=>boolean} Eligible categories
 */
export const deliveryFilter = (prefs, now) => {
  const date = now === undefined ? null : new Date(now);
  const muted =
    date &&
    quiet(
      prefs.start * 60 + (prefs.startMinute ?? 0),
      prefs.end * 60 + (prefs.endMinute ?? 0),
      date.getUTCHours() * 60 + date.getUTCMinutes()
    );
  return row => {
    const category = row.activity === 'usage' ? 'usage' : row.kind;
    if (!prefs.kinds.some(kind => kind === category)) {
      return false;
    }
    if (row.severity === 'critical') {
      return !muted || prefs.allowCritical === true;
    }
    return !muted && !prefs.onlyCritical?.some(kind => kind === category);
  };
};

/** @typedef {{
 * person: Person, channel: typeof deliveryPlatforms[number], runtime: ChannelRuntime,
 * projectIds: string[] | null, preferences: unknown, confirmedTo: string
 * }} PreparedDigest */

/**
 * Discard a prepared digest if its authorization or destination changed.
 * @param {HubDeps} deps - Leader messaging
 * @param {PreparedDigest} prepared - The settings and scope used to prepare the digest
 * @returns {Promise<Person | undefined>} The recipient when delivery is still permitted
 */
const revalidate = async (deps, { person, projectIds, preferences }) => {
  const { services } = deps;
  const latest = await lookupRecipient(services, person.id);
  if (!latest) {
    return;
  }
  const [projects, delivery] = await Promise.all([
    readableProjects(services.projects, latest),
    services.kv.get('notification-delivery', `person:${person.id}`),
  ]);
  if (
    isDeepStrictEqual(latest.roles, person.roles) &&
    isDeepStrictEqual(latest.groups, person.groups) &&
    isDeepStrictEqual(
      effectivePermissions(latest),
      effectivePermissions(person)
    ) &&
    isDeepStrictEqual(projects, projectIds) &&
    isDeepStrictEqual(delivery, preferences)
  ) {
    return latest;
  }
};

/**
 * Apply digest preferences and scope at the adapter's submission boundary.
 * @param {HubDeps} deps - Leader messaging
 * @param {PreparedDigest} prepared - Settings and scope used to prepare the digest
 * @param {() => boolean} allowedNow - Whether quiet hours permit delivery
 * @returns {DispatchDm} The digest guard
 */
const digestDispatch = (deps, prepared, allowedNow) =>
  guardDispatch(deps, {
    ...prepared,
    digest: true,
    allowedNow,
    /**
     * Recheck this digest's rights and quiet hours.
     * @returns {Promise<Person | undefined>} The live recipient when the digest may still be sent.
     */
    authorize() {
      return revalidate(deps, prepared);
    },
  });

/**
 * Sends one digest through the guarded private route.
 * @param {HubDeps} deps - Leader messaging
 * @param {PreparedDigest} prepared - The settings and scope used to prepare it
 * @param {ReturnType<typeof deliverySchema.parse>} prefs - Effective filters
 * @param {DigestGroup[]} unsent - Notices in delivery order
 * @returns {Promise<DigestGroup[]>} Groups actually delivered
 */
const sendBatch = async (deps, prepared, prefs, unsent) => {
  const { channel } = prepared;
  const { text, count } = digestBatch(
    // The dashboard rebuilds its copy from the entries themselves.
    unsent
      .slice(0, 10)
      .map(({ row }) =>
        channel === 'web' ? digestLine(row) : chatDigestLine(row)
      ),
    Math.min(BODY_LIMITS[channel], NOTIFICATION_TEXT_LIMIT)
  );
  const pending = unsent.slice(0, count);
  const keys = pending.map(({ row }) => row.key);

  const message = {
    ...internalNotifySchema.parse({
      kind: 'info',
      text,
      dm: true,
      notificationKeys: prepared.channel === 'web' ? keys : undefined,
    }),
    digest: true,
    inbox: true,
  };
  const dispatch = digestDispatch(deps, prepared, () => {
    const audible = deliveryFilter(prefs, deps.clock.now());
    return !silent(deps) && pending.every(({ row }) => audible(row));
  });
  const outcome = await dmOn(deps, prepared.runtime, prepared.person, {
    ...message,
    dispatch,
    confirmedTo: prepared.confirmedTo,
  });
  return outcome === 'sent' ? pending : [];
};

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

/** Send eligible entries and record only the keys actually delivered.
 * @param {HubDeps} deps - Leader messaging
 * @param {Omit<PreparedDigest,"projectIds">} prepared - Destination and authorization snapshot
 * @param {ReturnType<typeof deliverySchema.parse>} prefs - Effective filters
 * @param {{id:string,interval:number,now:number}} timing - Channel schedule
 */
const deliverChannel = async (deps, prepared, prefs, { id, interval, now }) => {
  const { services } = deps;
  const { person, runtime } = prepared;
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
  const eligible = deliveryFilter(prefs);
  const seen = new Set(previous);
  const settings = deps.hub.messagingSettings();
  const { groups, queue } = pendingGroups(items, unreadGroups, {
    seen,
    waiting,
    now,
    /** @param {Item} row - An unread occurrence or its group headline
     * @returns {boolean} Whether channel and category preferences permit it */
    eligible: row =>
      eligible(row) &&
      subscriptionFrequency(settings, runtime.id, row) !== 'never',
  });
  if (!isDeepStrictEqual(waiting ?? {}, queue)) {
    await savePending(services, id, queue);
  }
  if (typeof lastSent === 'number' && now - lastSent < interval) {
    return;
  }
  const audible = deliveryFilter(prefs, now);
  const unsent = scheduled(
    deps,
    runtime.id,
    groups.filter(({ row }) => audible(row)),
    interval
  );
  if (!unsent.length) {
    return;
  }
  const sent = await sendBatch(
    deps,
    { ...prepared, projectIds },
    prefs,
    unsent
  );
  if (sent.length) {
    await recordBatch(deps, id, {
      seen,
      queue,
      sent,
      channel: prepared.channel,
    });
  }
};

/** Formats a subscribed digest item for a chat platform.
 * @param {Parameters<typeof digestLine>[0]} row - Visible inbox item
 * @returns {string} The line with its category marker
 */
const chatDigestLine = row => {
  const decision =
    row.kind === 'approval' &&
    (row.detail === DECISION_KIND || row.detail === DECISION_OVERDUE);
  const line =
    decision && row.digest === undefined
      ? digestLine({ ...row, digest: decisionTitle(row.title) })
      : digestLine(row);
  return marked(inboxCategory(row), line);
};

/**
 * Send at most one digest per platform per minute, privately. Recheck
 * visibility before each send so queued items cannot survive a role change.
 * @param {HubDeps} deps - Leader messaging
 * @param {string} personId - Recipient id
 * @returns {Promise<void>}
 */
const deliverPerson = async (deps, personId) => {
  const { services } = deps;
  const owner = `person:${personId}`;
  const raw = await services.kv.get('notification-delivery', owner);
  const initial = deliverySchema.safeParse(raw).data;
  for (const channel of new Set(initial?.channels)) {
    const id = `${owner}:${channel}`;
    const person = await lookupRecipient(services, personId);
    if (!person) {
      return;
    }
    const current = await services.kv.get('notification-delivery', owner);
    const stored = deliverySchema.safeParse(current).data;
    if (!stored?.channels.includes(channel)) {
      continue;
    }
    const subscription = stored.byChannel?.[channel];
    const prefs = subscription
      ? {
          ...stored,
          kinds: subscription.kinds,
          onlyCritical: subscription.onlyCritical,
        }
      : stored;
    if (!prefs.kinds.length) {
      continue;
    }
    const route = await privateRuntime(deps, person, channel);
    if (!route) {
      continue;
    }
    const now = deps.clock.now();
    const interval = (subscription?.intervalMinutes ?? 0) * MINUTE_MS;
    await deliverChannel(
      deps,
      { person, channel, ...route, preferences: current },
      prefs,
      { id, interval, now }
    );
  }
};

/**
 * Only the leader's hub runs this timer.
 * @param {HubDeps} deps - Messaging
 * @returns {Promise<void>}
 */
export const deliverInbox = async deps => {
  const active = await deps.hub.leading();
  if (!active) {
    return;
  }
  const people = await deps.services.people.list();
  for (const person of people) {
    try {
      await deliverPerson(deps, person.id);
    } catch (error) {
      deps.log.warn(
        { err: error, personId: person.id },
        'notification digest failed'
      );
    }
  }
};
