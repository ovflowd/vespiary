import { isDeepStrictEqual } from 'node:util';

import { MINUTE_MS, NOTIFICATION_TEXT_LIMIT } from '#core/constants.mjs';
import { forbidden } from '#core/errors.mjs';
import {
  deliveryPlatforms as platforms,
  deliverySchema,
  digestBatch,
  digestLine,
  inboxOf,
} from '#services/notifications.mjs';
import { effectivePermissions } from '#services/permissions.mjs';
import { readableProjects } from '#services/read-scope.mjs';

import {
  dmOn,
  guardDispatch,
  lookupRecipient,
  verifiedDestination,
} from './direct-message.mjs';
import { BODY_LIMITS } from './format.mjs';
import { identityOn } from './model.mjs';
import { enqueueInternal, internalNotifySchema } from './outbox.mjs';
import { due, frequencyFor, quiet, silent } from './schedule.mjs';
import { marked } from './style.mjs';
import { channelsWithWeb } from './web-chat.mjs';

/** @import {ChannelConfig, ChannelRuntime, HubDeps} from './types.d.ts' */
/** @import {DispatchDm} from './direct-message.d.ts' */
/** @import {Person} from '#services/types.d.ts' */

export { quiet };

/** Find the confirmed bot even when several bots share a platform.
 * @param {HubDeps['services']} services - Current data
 * @param {Person} person - Current recipient
 * @param {ChannelConfig[]} bots - Candidate bots
 * @returns {Promise<ChannelConfig | undefined>} A confirmed route
 */
const confirmedBot = async (services, person, bots) => {
  for (const bot of bots) {
    const verified = await verifiedDestination(services, person, bot);
    if (verified) {
      return bot;
    }
  }
};

/**
 * Resolve the same permitted bot as the digest, without returning chat IDs.
 * @param {HubDeps['services']} services - Current data
 * @param {string} personId - Signed-in person
 * @param {{channel:typeof platforms[number], now:number}} [test] - Single private test
 * @returns
 * {Promise<{ connected: string[]; unconfirmedChats: string[]; offline: string[]; dmDisabled: string[]; }>}
 * Platform labels grouped by connection and verification status.
 */
export const deliveryStatus = async (services, personId, test) => {
  const person = await services.people.get(personId, { idOnly: true });
  const settings = await services.settings.get('messaging');
  const channels = channelsWithWeb(settings);
  const connected = [];
  const offline = [];
  const dmDisabled = [];
  const unconfirmedChats = [];
  for (const platform of platforms) {
    const configured = channels.filter(
      c => c.platform === platform && c.enabled
    );
    if (!configured.length) {
      continue;
    }
    if (configured.every(c => !c.dm)) {
      dmDisabled.push(platform);
      continue;
    }
    const bot = await confirmedBot(services, person, configured);
    if (bot) {
      const report = await services.eventsLog.latest('messaging.status', {
        subjectId: bot.id,
      });
      if (report && report.data.status !== 'connected') {
        offline.push(platform);
        continue;
      }
      connected.push(platform);
      if (test?.channel === platform) {
        await enqueueInternal(
          services,
          {
            kind: 'test',
            text: 'Test notification from Vespiary.',
            recipientIds: [personId],
            channel: bot.id,
            dm: true,
          },
          test.now
        );
      }
    } else if (platform !== 'web' && identityOn(person, platform)) {
      unconfirmedChats.push(platform);
    }
  }
  if (test && !connected.includes(test.channel)) {
    throw forbidden('Connect this channel before sending a test.');
  }
  return { connected, unconfirmedChats, offline, dmDisabled };
};

/** @param {HubDeps['services']} services - Current data
 * @param {string} personId - Signed-in person
 * @returns {Promise<string[]>} Platform labels with an address awaiting confirmation.
 */
export const unconfirmedChats = async (services, personId) => {
  const status = await deliveryStatus(services, personId);
  return status.unconfirmedChats;
};

/**
 * @param {HubDeps} deps - Messaging
 * @param {Person} person - Current recipient
 * @param {typeof platforms[number]} channel - Preferred platform
 * @returns {Promise<ChannelRuntime | null>} The eligible connected runtime, if one exists.
 */
const privateRuntime = async ({ services, hub }, person, channel) => {
  const runtimes = hub.runtimes().filter(r => r.config.platform === channel);
  const bot = await confirmedBot(
    services,
    person,
    runtimes.map(r => r.config)
  );
  return runtimes.find(r => r.config === bot) ?? null;
};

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

/**
 * The chat schedule holds for a subscription too: a category set to never is
 * left out, an interval or daily rule holds entries back until one of them is
 * due, and nothing goes out in the instance's quiet hours.
 *
 * @template {{kind:string,severity:string,activity?:string,at:number}} T
 * @param {HubDeps} deps - Settings and time
 * @param {string} channel - Channel id
 * @param {T[]} rows - Entries the person chose and has not had
 * @returns {T[]} Those that may go out now
 */
const scheduled = (deps, channel, rows) => {
  if (silent(deps)) {
    return [];
  }
  const settings = deps.hub.messagingSettings();
  const ruled = rows.map(row => {
    const category = inboxCategory(row);
    const frequency = frequencyFor(settings, { category }, channel, false);
    return { row, category, frequency };
  });
  const open = new Set(
    ruled
      .filter(
        ({ row, category, frequency }) =>
          frequency !== 'never' &&
          (frequency === 'immediate' ||
            due(deps, {
              frequency,
              createdAt: row.at,
              message: { category },
            }))
      )
      .map(item => item.frequency)
  );
  return ruled.flatMap(item => (open.has(item.frequency) ? [item.row] : []));
};

/** Apply quiet hours and category restrictions independently.
 * @param {ReturnType<typeof deliverySchema.parse>} prefs - Stored UTC preferences
 * @param {number} now - Delivery instant
 * @returns {(row:{kind:string,severity:string,activity?:string})=>boolean} Eligible categories
 */
export const deliveryFilter = (prefs, now) => {
  const date = new Date(now);
  const muted = quiet(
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
 * person: Person, channel: typeof platforms[number], runtime: ChannelRuntime,
 * projectIds: string[] | null, preferences: unknown
 * }} PreparedDigest */

/**
 * Discard a prepared digest if its authorization or destination changed.
 * @param {HubDeps} deps - Leader messaging
 * @param {PreparedDigest} prepared - The settings and scope used to prepare the digest
 * @returns {Promise<Person | undefined>} The recipient when delivery is still permitted
 */
const revalidate = async (
  deps,
  { person, channel, runtime, projectIds, preferences }
) => {
  const { services } = deps;
  const latest = await lookupRecipient(services, person.id);
  if (!latest) {
    return;
  }
  const [destination, projects, delivery] = await Promise.all([
    privateRuntime(deps, latest, channel),
    readableProjects(services.projects, latest),
    services.kv.get('notification-delivery', `person:${person.id}`),
  ]);
  if (
    destination === runtime &&
    isDeepStrictEqual(latest.roles, person.roles) &&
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
 * @param {{text:string, keys:string[], prefs:ReturnType<typeof deliverySchema.parse>, pending:{kind:string,severity:string,activity?:string}[]}} batch - The text and its items
 * @returns {ReturnType<typeof dmOn>} The send outcome
 */
const sendBatch = (deps, prepared, { text, keys, prefs, pending }) => {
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
  const dispatch = digestDispatch(
    deps,
    prepared,
    () =>
      !silent(deps) && pending.every(deliveryFilter(prefs, deps.clock.now()))
  );
  return dmOn(deps, prepared.runtime, prepared.person, {
    ...message,
    dispatch,
  });
};

/** Send eligible entries and record only the keys actually delivered.
 * @param {HubDeps} deps - Leader messaging
 * @param {Omit<PreparedDigest,"projectIds">} prepared - Destination and authorization snapshot
 * @param {ReturnType<typeof deliverySchema.parse>} prefs - Effective filters
 * @param {{id:string,interval:number,now:number,started?:number}} timing - Channel schedule
 */
const deliverChannel = async (
  deps,
  prepared,
  prefs,
  { id, interval, now, started }
) => {
  const { services } = deps;
  const { person, channel, runtime } = prepared;
  const previous = await services.kv.get('notification-sent', id);
  const { items, projectIds } = await inboxOf(services, person, now);
  const eligible = deliveryFilter(prefs, now);
  const seen = new Set(previous);
  const chosen = items.filter(
    row => !row.read && eligible(row) && !seen.has(row.key)
  );
  const unsent = scheduled(deps, runtime.id, chosen);
  if (!unsent.length) {
    if (started !== undefined) {
      await services.kv.delete('notification-interval', id);
    }
    return;
  }
  // Some sources, including pending terms, have no creation time and
  // report "now" on every sweep. Anchor the first interval in the store.
  if (interval && started === undefined) {
    const oldest = Math.min(now, ...unsent.map(row => row.at));
    if (now - oldest < interval) {
      await services.kv.set('notification-interval', id, oldest);
      return;
    }
  }
  const { text, count } = digestBatch(
    // The dashboard rebuilds its copy from the entries themselves.
    unsent
      .slice(0, 10)
      .map(row =>
        channel === 'web'
          ? digestLine(row)
          : marked(inboxCategory(row), digestLine(row))
      ),
    Math.min(BODY_LIMITS[channel], NOTIFICATION_TEXT_LIMIT)
  );
  const pending = unsent.slice(0, count);
  const keys = pending.map(row => row.key);
  const outcome = await sendBatch(
    deps,
    { ...prepared, projectIds },
    { text, keys, prefs, pending }
  );
  if (outcome === 'sent') {
    await services.kv.set(
      'notification-sent',
      id,
      [...seen, ...keys].slice(-1000)
    );
    if (interval) {
      await services.kv.set('notification-interval', id, deps.clock.now());
    }
  }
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
    const runtime = await privateRuntime(deps, person, channel);
    if (!runtime) {
      continue;
    }
    const now = deps.clock.now();
    const interval = (subscription?.intervalMinutes ?? 0) * MINUTE_MS;
    let started;
    if (interval) {
      started = await services.kv.get('notification-interval', id);
    }
    if (started !== undefined && now - started < interval) {
      continue;
    }
    await deliverChannel(
      deps,
      { person, channel, runtime, preferences: current },
      prefs,
      { id, interval, now, started }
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
