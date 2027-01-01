import { DAY_MS, MINUTE_MS } from '#core/constants.mjs';
import {
  DAILY_NOTIFICATION_TIME,
  REMINDER_BACKOFF_CAP_MINUTES,
} from '#web/lib/notification-defaults.mjs';

import { localTime } from './brief.mjs';
import { NOTES_NAMESPACE, OUTBOX_RETRY_MS } from './constants.mjs';
import { retryAt } from './notification-budget.mjs';

/** @import { HubDeps, OutboundMessage, MessagingSettings, ChannelRuntime, DeliveryResult } from './types.d.ts' */
/** @import { Approval, Person } from '#services/types.d.ts' */

/** @typedef {{runtime:ChannelRuntime, alternatives?:ChannelRuntime[], person?:Person, decision?:Approval, message:OutboundMessage, done:Set<string>, result:DeliveryResult, createdAt:number, frequency:string, target:string}} Pending */

/** @typedef {{items:Pending[],createdAt:number,held?:boolean}} Batch */

/**
 * Equal times disable quiet hours. All three values use the same UTC unit.
 * @param {number} start - First quiet hour
 * @param {number} end - First audible hour
 * @param {number} hour - Current UTC hour
 * @returns {boolean} Whether muted
 */
export const quiet = (start, end, hour) =>
  start > end ? hour >= start || hour < end : hour >= start && hour < end;

/** @param {string} time - Local clock
 * @returns {number} Minutes after midnight
 */
const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** Read the preset now, not when the notice was queued.
 * @param {Pick<OutboundMessage,'presets'>} message - Notice
 * @param {MessagingSettings['progress']['level']} level - Preset in force
 * @returns {'immediate'|'never'} What it does without a rule
 */
const routine = ({ presets }, level) =>
  !presets || presets.includes(level) ? 'immediate' : 'never';

/** Resolve the most specific rule without granting a new route.
 * @param {MessagingSettings} settings - Live settings
 * @param {Pick<OutboundMessage,'category'|'presets'|'quietDefault'> & { fallback?: string }} message - Notice and optional defaults
 * @param {string} channel - Channel id
 * @param {boolean} group - Public summary
 * @returns {string} Delivery frequency
 */
export const frequencyFor = (
  { notifications, progress },
  message,
  channel,
  group
) => {
  const { category } = message;
  if (!category) {
    return 'immediate';
  }
  const route = notifications?.channels?.[channel]?.[group ? 'group' : 'dm'];
  const override = [
    route?.[category],
    notifications?.defaults?.[category],
  ].find(value => value && value !== 'inherit');
  if (category === 'brief' && !progress.dailyBrief) {
    return 'never';
  }
  // A group hears nothing on its own, so the preset's own default is private.
  const notice = group ? { ...message, quietDefault: undefined } : message;
  return (
    override ?? message.fallback ?? presetFrequency(notice, progress.level)
  );
};

/** The orchestrator's own notes have a default of their own per person: at
 * once, or in the daily digest.
 * @param {OutboundMessage} message - Notice
 * @param {Person} [person] - Private recipient
 * @returns {OutboundMessage & { fallback?: string }} It with that default
 */
export const withDefault = (message, person) =>
  message.digestFor && person
    ? {
        ...message,
        fallback: message.digestFor.includes(person.id) ? 'daily' : 'immediate',
      }
    : message;

/** Lines that ask nothing of anyone, so they can share a message. */
const ROUTINE = new Set(['progress', 'finished']);

/** What asks a person to act or is addressed to them. */
const ASKED = new Set(['approvals', 'questions', 'messages']);

/** @param {Pick<OutboundMessage,'category'|'presets'|'quietDefault'>} message - Notice
 * @param {MessagingSettings['progress']['level']} level - Base schedule
 * @returns {string} The frequency before overrides
 */
const presetFrequency = (message, level) => {
  if (level === 'attention') {
    const asked = ASKED.has(message.category ?? '') ? 'immediate' : 'never';
    return message.quietDefault ?? asked;
  }
  return message.category === 'brief' ? 'daily' : routine(message, level);
};

/** @param {HubDeps} deps - Current time and instance zone
 * @returns {boolean} Whether scheduled chat must wait
 */
export const silent = ({ hub, clock }) => {
  const options = hub.messagingSettings().notifications;
  return Boolean(
    options &&
    (options.quietStart || options.quietEnd) &&
    quiet(
      minutes(options.quietStart ?? '00:00'),
      minutes(options.quietEnd ?? '00:00'),
      localTime(clock.now(), hub.timezone()).minutes
    )
  );
};

/** @param {HubDeps} deps - Leader
 * @param {Pick<Pending,'frequency'|'createdAt'> & {message: Pick<OutboundMessage,'category'>}} item - What waits
 * @returns {boolean} Has this interval elapsed?
 */
export const due = ({ clock, hub }, { frequency, createdAt, message }) => {
  const now = clock.now();
  if (frequency === 'daily') {
    if (message.category === 'brief') {
      return true;
    }
    const at =
      hub.messagingSettings().progress.dailyBrief ?? DAILY_NOTIFICATION_TIME;
    const then = localTime(createdAt, hub.timezone());
    const today = localTime(now, hub.timezone());
    const target = minutes(at);
    // Advance the calendar date, independent of the length of a local day.
    const deadline =
      then.minutes < target
        ? then.date
        : new Date(Date.parse(then.date) + DAY_MS).toISOString().slice(0, 10);
    return (
      today.date > deadline ||
      (today.date === deadline && today.minutes >= target)
    );
  }
  return now - createdAt >= Number.parseInt(frequency, 10) * MINUTE_MS;
};

export const REMINDERS = 'messaging-reminders';
const REMINDER_BACKOFF = 'messaging-reminder-backoff';

/** Forgets when old requests were last reminded about and old notes sent.
 * @param {HubDeps['services']['kv']} kv - Store of the reminders
 * @param {number} before - Older than this
 * @returns {Promise<void>} */
export const pruneReminders = async (kv, before) => {
  await kv.prune(REMINDERS, before);
  await kv.prune(REMINDER_BACKOFF, before);
  await kv.prune(NOTES_NAMESPACE, before);
};

/** @param {OutboundMessage} message - Notice
 * @param {string} target - Private recipient or group
 * @returns {string|null} Stable identity, independent of the event id
 */
export const reminderKey = (message, target) =>
  message.approvalId ? `${target}:${message.approvalId}` : null;

/** @typedef {{at:number, count:number}} ReminderRecord */

/** Use backoff only for the matching timestamp. An older leader can update
 * the timestamp on its own. Also accept objects from the earlier format.
 * @param {HubDeps['services']['kv']} kv - Shared store
 * @param {string} key - Reminder identity
 * @returns {Promise<ReminderRecord|undefined>} Last delivery and backoff count
 */
const reminderRecord = async (kv, key) => {
  const saved = await kv.get(REMINDERS, key);
  if (typeof saved !== 'number') {
    return saved;
  }
  const backoff = await kv.get(REMINDER_BACKOFF, key);
  return { at: saved, count: backoff?.at === saved ? backoff.count : 0 };
};

/** Suppress duplicate approval notices even across leader changes.
 * @param {HubDeps} deps - Leader
 * @param {OutboundMessage} message - Notice
 * @param {string} target - Audience
 * @returns {Promise<boolean>} True if a recent delivery covers this notice
 */
const repeated = async ({ hub, clock, services }, message, target) => {
  const key = reminderKey(message, target);
  if (!key) {
    return false;
  }
  const record = await reminderRecord(services.kv, key);
  if (!record) {
    return false;
  }
  const { notifications, progress } = hub.messagingSettings();
  const attention = progress.level === 'attention';
  const base = notifications?.reminderMinutes ?? 0;
  const gap = attention
    ? Math.min(
        base * 2 ** record.count,
        Math.max(base, REMINDER_BACKOFF_CAP_MINUTES)
      )
    : base;
  return !message.reminder || clock.now() - record.at < gap * MINUTE_MS;
};

/**
 * @param {Pick<Pending,'target'|'done'>} item - Destination across all routes
 * @returns {number} Length of the prefix already delivered
 */
export const deliveredOffset = ({ target, done }) => {
  const prefix = `offset:${target}:`;
  for (const key of done) {
    if (key.startsWith(prefix)) {
      return Number(key.slice(prefix.length));
    }
  }
  return 0;
};

/** Enforce the schedule after resolving a live route, before taking its budget.
 * @param {HubDeps} deps - Leader
 * @param {Batch|undefined} batch - This outbox pass
 * @param {Omit<Pending,'frequency'|'createdAt'>} item - Destination
 * @returns {Promise<'send'|'skip'|'queued'>} Whether to try another route
 */
export const schedule = async (deps, batch, item) => {
  const { message, runtime, person, target, done, result } = item;
  if (!batch || !message.category) {
    return 'send';
  }
  const frequency = frequencyFor(
    deps.hub.messagingSettings(),
    withDefault(message, person),
    runtime.id,
    !person
  );
  if (frequency === 'never') {
    return 'skip';
  }
  if (
    message.reminder &&
    !deps.hub.messagingSettings().notifications?.reminderMinutes
  ) {
    done.add(target);
    return 'queued';
  }
  const duplicate = await repeated(deps, message, target);
  if (duplicate) {
    if (message.reminder) {
      // Recheck the live decision, schedule and destination on the next pass.
      retryAt(result, deps.clock.now() + OUTBOX_RETRY_MS);
    } else {
      done.add(target);
    }
    return 'queued';
  }
  if (frequency === 'immediate') {
    if (silent(deps)) {
      batch.held = true;
    }
    // A changed schedule or recovered route must resume the same digest.
    // Progress lines that wait together arrive as one message. A failure
    // among them keeps its own.
    const joins = message.kind === 'progress' && ROUTINE.has(message.category);
    if (!batch.held && !joins && !deliveredOffset(item)) {
      return 'send';
    }
  }
  batch.items.push({ ...item, createdAt: batch.createdAt, frequency });
  return 'queued';
};

/** @param {HubDeps} deps - Store and clock
 * @param {OutboundMessage} message - Notice
 * @param {string} target - Successful destination
 */
export const remember = async (deps, message, target) => {
  const key = reminderKey(message, target);
  if (!key) {
    return;
  }
  // The notice is out. Failing here would send it again on the next pass.
  try {
    const { kv } = deps.services;
    const at = deps.clock.now();
    const settings = deps.hub.messagingSettings();
    if (settings.progress.level !== 'attention') {
      await kv.set(REMINDERS, key, at);
      return;
    }
    await kv.transaction(async () => {
      let count = 0;
      if (message.reminder) {
        const previous = await reminderRecord(kv, key);
        count = (previous?.count ?? 0) + 1;
      }
      // Older versions still enforce their reminder gap from this timestamp.
      await kv.set(REMINDERS, key, at);
      await kv.set(REMINDER_BACKOFF, key, { at, count });
    });
  } catch (error) {
    deps.log.warn({ err: error }, 'reminder time not recorded');
  }
};

/** Avoid building a brief or storing progress that no route wants.
 * @param {HubDeps['hub']} hub - Active channels
 * @param {Pick<OutboundMessage,'category'|'presets'|'quietDefault'>} notice - Category and defaults
 * @returns {boolean} Whether a route can use this notice
 */
export const wanted = (hub, notice) =>
  hub
    .runtimes()
    .some(({ id }) =>
      [true, false].some(
        group =>
          frequencyFor(hub.messagingSettings(), notice, id, group) !== 'never'
      )
    );
