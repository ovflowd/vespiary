import { MINUTE_MS } from '#core/constants.mjs';

import { decisionNotice } from './approval-notices.mjs';
import { BODY_LIMITS } from './format.mjs';
import { postNotice } from './group-notices.mjs';
import { budgetOf, retryAt, takeBudget } from './notification-budget.mjs';
import {
  deliveredOffset,
  due,
  frequencyFor,
  remember,
  reminderKey,
  silent,
  withDefault,
} from './schedule.mjs';
import { headerKey, marked, todo } from './style.mjs';

/** @import { Pending } from './schedule.mjs' */
/** @import { HubDeps, OutboundMessage } from './types.d.ts' */
/** @import { sendOutboxDm } from './notifier.mjs' */

/** @typedef {{items:Pending[],message:OutboundMessage,offset?:number}} Chunk */

/** Keep public summaries separate and never invite a reaction to a digest.
 * @param {Pending} first - First original
 * @param {string} text - Whole lines or part of one long line
 * @returns {OutboundMessage} Combined notice
 */
const digest = (first, text) => ({
  ...first.message,
  kind: first.frequency === 'daily' ? 'brief' : 'info',
  digest: true,
  replyTo: {},
  ref: null,
  title: null,
  text,
  groupText: first.person ? undefined : text,
});

/** @param {Pending} item - Original and its destination
 * @param {string|null} publicUrl - Dashboard address
 * @returns {string} The body behind its category's emoji
 */
const entry = ({ message, person, decision }, publicUrl) => {
  let text = message.groupText;
  if (person && decision) {
    text = decisionNotice(decision, publicUrl, message.reminder === true);
  } else if (person && !message.approvalId) {
    text = [message.title, message.text].filter(Boolean).join(' · ');
  }
  return marked(
    headerKey(message),
    text ?? todo('open Approvals on the dashboard.')
  );
};

/** @param {HubDeps} deps - Leader
 * @param {Pending} first - Destination
 * @param {string} text - Proposed body
 * @returns {boolean} Whether the body fits even after styling and issue links
 */
const fits = ({ hub }, first, text) => {
  if (text.length > BODY_LIMITS[first.runtime.config.platform]) {
    return false;
  }
  let complete = true;
  hub.format(first.runtime, digest(first, text), () => {
    complete = false;
  });
  return complete;
};

/** @param {HubDeps} deps - Leader
 * @param {Pending} item - Destination
 * @param {string} text - Unsent portion of a long line
 * @returns {number} A prefix that fits without splitting a surrogate pair
 */
const prefixLength = (deps, item, text) => {
  let length = Math.min(text.length, BODY_LIMITS[item.runtime.config.platform]);
  while (length > 1 && !fits(deps, item, text.slice(0, length))) {
    length = Math.floor(length / 2);
  }
  if (
    length > 1 &&
    text.charCodeAt(length - 1) >= 0xd800 &&
    text.charCodeAt(length - 1) <= 0xdbff
  ) {
    length--;
  }
  return length;
};

/** A lone notice keeps its own header. A delayed approval does not: digests
 * send people to Approvals instead of carrying its answer line.
 * @param {HubDeps} deps - Leader
 * @param {Pending} first - Single held notice
 * @returns {boolean} Whether to send the original message
 */
const standalone = (deps, first) =>
  (first.message.approvalId
    ? first.frequency === 'immediate'
    : // The daily brief is a document of its own; other daily items join it.
      (first.frequency !== 'daily' || first.message.category === 'brief') &&
      fits(
        deps,
        first,
        first.person ? first.message.text : (first.message.groupText ?? '')
      )) && !deliveredOffset(first);

/** Keep matching warnings on one line when it can be delivered whole.
 * @param {HubDeps} deps - Leader
 * @param {Pending[]} items - One audience and interval
 * @param {string|null} publicUrl - Dashboard address
 * @returns {Generator<{originals:Pending[],line:string}>} Lines and the notices they cover
 */
function* digestLines(deps, items, publicUrl) {
  const groups = Map.groupBy(
    items,
    item => item.message.approvalId ?? item.message.warningKey ?? item
  );
  for (const originals of groups.values()) {
    const [item] = originals;
    const { message } = item;
    const line = entry(item, publicUrl);
    if (!message.warningKey || originals.length === 1) {
      yield { originals, line };
      continue;
    }
    // Behind what happened: the lines after it end with a link.
    const counted = line.replace(
      /\n|$/,
      end => ` (${originals.length} occurrences)${end}`
    );
    if (fits(deps, item, counted) && !originals.some(deliveredOffset)) {
      yield { originals, line: counted };
      continue;
    }
    // A partial line must retain its original text and offset across retries.
    for (const original of originals) {
      yield { originals: [original], line: entry(original, publicUrl) };
    }
  }
}

/** Pack whole originals together. A long original travels alone, with its
 * successful prefix recorded per destination across retries and route changes.
 * @param {HubDeps} deps - Leader
 * @param {Pending[]} items - One audience and interval
 * @param {string|null} publicUrl - Dashboard address
 * @returns {Generator<Chunk>} Submissions in delivery order
 */
function* chunks(deps, items, publicUrl) {
  const [first] = items;
  if (items.length === 1 && standalone(deps, first)) {
    yield { items, message: first.message };
    return;
  }
  let text = '';
  /** @type {Pending[]} */
  let batch = [];
  for (const { originals, line } of digestLines(deps, items, publicUrl)) {
    const [item] = originals;
    let start = deliveredOffset(item);
    const combined = `${text}\n${line.slice(start)}`;
    if (batch.length && fits(deps, first, combined)) {
      text = combined;
      batch.push(...originals);
      continue;
    }
    if (batch.length) {
      yield { items: batch, message: digest(batch[0], text) };
      batch = [];
    }
    text = line.slice(start);
    while (!fits(deps, item, text)) {
      const length = prefixLength(deps, item, text);
      start += length;
      yield {
        items: originals,
        message: digest(item, text.slice(0, length)),
        offset: start,
      };
      text = line.slice(start);
    }
    if (start) {
      yield { items: originals, message: digest(item, text) };
      text = '';
    } else {
      batch.push(...originals);
    }
  }
  if (batch.length) {
    yield { items: batch, message: digest(batch[0], text) };
  }
}

/** @param {HubDeps} deps - Leader
 * @param {Chunk} chunk - Due items
 * @param {typeof sendOutboxDm} send - Guarded private delivery
 * @returns {Promise<'sent'|'retry'|'alternate'|'limited'>} Submission outcome
 */
const submit = async (deps, { items, message }, send) => {
  const { runtime, person } = items[0];
  const originals = items.map(item => item.message);
  if (!person) {
    const result = { pending: false, retryAt: null, sent: 0 };
    const outcome = await postNotice(deps, runtime, {
      message,
      done: new Set(),
      result,
      originals,
    });
    if (outcome === 'refused') {
      for (const item of items) {
        item.done.add(`refused:${runtime.id}`);
      }
      return 'retry';
    }
    return outcome;
  }
  const slot = takeBudget(deps, originals, runtime);
  if (slot.nextAt !== null) {
    return 'limited';
  }
  const outcome = await send(deps, runtime, person, { message, originals });
  if (outcome !== 'sent') {
    slot.release();
  }
  return outcome === 'sent' ? 'sent' : 'alternate';
};

/** @param {HubDeps} deps - Current settings
 * @param {Pending} item - Failed private delivery
 * @returns {Pending | undefined} Next enabled route
 */
const alternate = (deps, item) => {
  const routes = item.alternatives ?? [];
  for (const [index, runtime] of routes.entries()) {
    const frequency = frequencyFor(
      deps.hub.messagingSettings(),
      withDefault(item.message, item.person),
      runtime.id,
      false
    );
    if (frequency !== 'never') {
      return {
        ...item,
        runtime,
        frequency,
        alternatives: routes.slice(index + 1),
      };
    }
  }
};

/** @param {HubDeps} deps - Leader
 * @param {Pending} item - Unsent original
 */
const retry = (deps, item) => {
  retryAt(
    item.result,
    (Math.floor(deps.clock.now() / MINUTE_MS) + 1) * MINUTE_MS
  );
};

/** @param {HubDeps} deps - Leader
 * @param {Chunk} chunk - Delivered content
 */
const acknowledge = async (deps, chunk) => {
  const reminders = new Set();
  for (const { done, message, target } of chunk.items) {
    const prefix = `offset:${target}:`;
    for (const key of done) {
      if (key.startsWith(prefix)) {
        done.delete(key);
      }
    }
    if (chunk.offset) {
      done.add(`${prefix}${chunk.offset}`);
    } else {
      done.add(target);
      const key = reminderKey(message, target);
      if (key && !reminders.has(key)) {
        reminders.add(key);
        await remember(deps, message, target);
      }
    }
  }
};

/** @param {HubDeps} deps - Leader
 * @param {Pending[]} items - One route and frequency
 * @param {typeof sendOutboxDm} send - Guarded private delivery
 * @param {Pending[]} fallback - Alternate routes to try next
 */
const flushGroup = async (deps, items, send, fallback) => {
  const { frequency } = items[0];
  const ready =
    !silent(deps) &&
    (frequency === 'immediate' || items.some(item => due(deps, item)));
  const dueItems = items.filter(item => {
    if (ready && (frequency !== 'daily' || due(deps, item))) {
      return true;
    }
    retry(deps, item);
    return false;
  });
  if (dueItems.length) {
    await sendChunks(deps, dueItems, send, fallback);
  }
};

/** @param {HubDeps} deps - Leader
 * @param {Pending[]} dueItems - Due originals on one route
 * @param {typeof sendOutboxDm} send - Guarded private delivery
 * @param {Pending[]} fallback - Alternate routes to try next
 */
const sendChunks = async (deps, dueItems, send, fallback) => {
  let publicUrl = null;
  if (dueItems.some(item => item.decision)) {
    const instance = await deps.services.settings.get('instance');
    publicUrl = instance.publicUrl;
  }
  // A failed prefix also holds back the remaining parts of that original.
  const failed = new Set();
  for (const chunk of chunks(deps, dueItems, publicUrl)) {
    if (failed.has(chunk.items[0])) {
      continue;
    }
    const outcome = await submit(deps, chunk, send);
    if (outcome === 'sent') {
      await acknowledge(deps, chunk);
      continue;
    }
    // One spent budget must not hold back what another, or none, covers.
    const budgets = Map.groupBy(chunk.items, item => budgetOf(item.message));
    if (outcome === 'limited' && budgets.size > 1) {
      for (const items of budgets.values()) {
        await sendChunks(deps, items, send, fallback);
      }
      continue;
    }
    for (const item of chunk.items) {
      failed.add(item);
      const next = outcome === 'alternate' ? alternate(deps, item) : undefined;
      if (next) {
        fallback.push(next);
      } else {
        retry(deps, item);
      }
    }
  }
};

/** Batch only deliveries that share a route. Web history also needs the same
 * visibility metadata on every line.
 * @param {HubDeps} deps - Leader
 * @param {Pending[]} pending - This pass's deferred notices
 * @param {typeof sendOutboxDm} send - Guarded private delivery
 */
export const flushDigests = async (deps, pending, send) => {
  let routes = pending;
  while (routes.length) {
    const groups = Map.groupBy(
      routes,
      ({ runtime, target, frequency, message: m }) =>
        JSON.stringify([
          runtime.id,
          target,
          frequency,
          String(runtime.config.platform) === 'web' && [
            m.projectId,
            m.requiredPermission,
            m.ownerOnly,
            m.recipientRoles,
            m.approvalId,
          ],
        ])
    );
    routes = [];
    for (const items of groups.values()) {
      await flushGroup(deps, items, send, routes);
    }
  }
};
