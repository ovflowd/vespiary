import { recipientsFor } from '#access/index.mjs';
import { HOUR_MS } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { DAILY_NOTIFICATION_TIME } from '#web/lib/notification-defaults.mjs';

import {
  MESSAGE_CHARS,
  NOTES_NAMESPACE,
  NOTES_PER_HOUR,
} from './constants.mjs';
import {
  enqueueNotification,
  parseNotification,
  put,
  snapshotAudience,
} from './outbox.mjs';

/** @import { Person, Services } from '#services/types.d.ts' */
/** @import { NotificationInput, OutboundMessage } from './types.d.ts' */

/** A person has to act on these. Anything else can wait for the digest. */
const TO_ACT_ON = new Set(['question', 'blocked', 'alert']);

/**
 * Takes one of the notes a person may get at once within an hour. The count is
 * shared, since any node can queue a note.
 *
 * @param {Services['kv']} kv - Shared store
 * @param {string} id - The person
 * @param {number} now - Current time
 * @returns {Promise<boolean>} False when they had as many already
 */
const takeSlot = async (kv, id, now) => {
  for (;;) {
    /** @type {number[] | undefined} */
    const saved = await kv.get(NOTES_NAMESPACE, id);
    const recent = (saved ?? []).filter(at => at > now - HOUR_MS);
    if (recent.length >= NOTES_PER_HOUR) {
      return false;
    }
    const taken = await kv.compareAndSet(NOTES_NAMESPACE, id, saved, [
      ...recent,
      now,
    ]);
    if (taken) {
      return true;
    }
  }
};

/**
 * @param {string} category - The note's category
 * @param {string} rule - The saved rule for it
 * @returns {string | undefined} What the rule means for the note, unless it
 * goes out at once
 */
const ruleNote = (category, rule) =>
  rule === 'immediate'
    ? undefined
    : `The saved notification rule for ${category} is ${rule}, unless a channel has its own.`;

/**
 * @param {boolean} act - Whether the note asks people to act
 * @param {string[]} waiting - Names of those who had enough within the hour
 * @param {string} digest - The digest and its time
 * @returns {string | undefined} Who gets the note later, and what to do about it
 */
const digestNote = (act, waiting, digest) => {
  if (!act) {
    return `Joins the ${digest}, unless a notification rule says otherwise: only what a person must act on goes out at once.`;
  }
  return waiting.length
    ? `${waiting.join(', ')} had ${NOTES_PER_HOUR} notes within the hour, so this one joins their ${digest}, unless a notification rule says otherwise. If somebody must act before that, file it with decision_request, which this limit never holds back.`
    : undefined;
};

/**
 * @param {Services} services - People directory
 * @param {OutboundMessage} message - A note
 * @param {Person[]} people - Everybody
 * @returns {Promise<string[]>} Who gets it: those it names, else the owners
 */
const recipientsOf = async (services, message, people) => {
  if (message.dm || message.to.length > 0) {
    const { ids } = await snapshotAudience(services, message);
    return [...ids];
  }
  return recipientsFor(
    { permission: 'instance.owner', resource: { scope: 'system' } },
    people
  ).map(owner => owner.id);
};

/**
 * Queues a note of the orchestrator. Only what a person has to act on arrives
 * at once, a few times an hour each; the rest joins their daily digest. A saved
 * rule for the category wins over both, so those notes are not counted. What
 * must never wait does not come this way: decisions, escalated requests and
 * approvals are records that stay open, and this limit does not touch them.
 * Vespiary's own alerts have rules of their own, and the default preset sends
 * only those that ask somebody to act.
 *
 * @param {Services} services - Store access
 * @param {NotificationInput} input - The note, validated here
 * @param {number} now - Current time
 * @returns {Promise<{ id: string, note?: string }>} The outbox entry id and, when
 * somebody gets the note later, the words that tell the orchestrator so
 */
export const enqueueNote = async (services, input, now) => {
  const message = parseNotification(input);
  if (message.text.length > MESSAGE_CHARS) {
    throw invalid(
      `a note has at most ${MESSAGE_CHARS} characters, this one has ${message.text.length}: say what happened and what to do, and leave the details on the job, request or board`
    );
  }
  if (message.kind === 'progress') {
    // A channel can leave out the progress of jobs, which this is not.
    message.kind = 'info';
  }
  const people = await services.people.list();
  const ids = await recipientsOf(services, message, people);

  const { notifications, progress } = await services.settings.get('messaging');
  const category = message.category ?? 'messages';
  const saved = notifications?.defaults?.[category];
  const rule = saved === 'inherit' ? undefined : saved;
  const act = TO_ACT_ON.has(message.kind);
  /** @type {string[]} */
  const later = act ? [] : ids;
  for (const id of act && !rule ? ids : []) {
    const free = await takeSlot(services.kv, id, now);
    if (!free) {
      later.push(id);
    }
  }
  message.digestFor = later;
  const { id } = await put(services, message, { now, done: [] });
  const names = people
    .filter(person => later.includes(person.id))
    .map(person => person.name);
  const time = progress.dailyBrief ?? DAILY_NOTIFICATION_TIME;
  const told = rule
    ? ruleNote(category, rule)
    : digestNote(act, names, `daily digest (${time})`);
  return told ? { id, note: told } : { id };
};

/**
 * Queues what a caller of the public tools sends to people. An operator's or
 * admin's client writes for a person, so only an orchestrator has limits.
 *
 * @param {Services} services - Store access
 * @param {string} role - The caller's role
 * @param {NotificationInput} input - The message, validated here
 * @param {number} now - Current time
 * @returns {ReturnType<typeof enqueueNote>} See {@link enqueueNote}
 */
export const enqueueFor = (services, role, input, now) =>
  role === 'orchestrator'
    ? enqueueNote(services, input, now)
    : enqueueNotification(services, input, { now });
