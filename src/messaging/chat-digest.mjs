import { MINUTE_MS } from '#core/constants.mjs';
import { cutText } from '#core/text.mjs';

import { BODY_LIMITS } from './format.mjs';
import { postNotice } from './group-notices.mjs';
import { retryAt, takeBudget } from './notification-budget.mjs';
import { due, remember, silent } from './schedule.mjs';

/** @import { Pending } from './schedule.mjs' */
/** @import { HubDeps, OutboundMessage } from './types.d.ts' */
/** @import { sendOutboxDm } from './notifier.mjs' */

/** Keep public summaries separate and never invite a reaction to a digest.
 * @param {Pending[]} items - One audience and interval
 * @returns {OutboundMessage} Combined notice
 */
const digest = items => {
  const [first] = items;
  if (items.length === 1 && first.frequency === 'immediate') {
    return first.message;
  }
  const daily = first.frequency === 'daily';
  /** @type {Map<string|number,string>} */
  const lines = new Map();
  for (const { message, person } of items) {
    const line =
      person && !message.approvalId ? message.text : message.groupText;
    lines.set(
      message.approvalId ?? lines.size,
      line ?? 'Open Approvals on the dashboard.'
    );
  }
  const limit = BODY_LIMITS[first.runtime.config.platform];
  const text = cutText([...lines.values()].join('\n'), limit);
  return {
    ...first.message,
    kind: daily ? 'brief' : 'info',
    ref: null,
    title: daily ? null : 'Digest',
    text,
    groupText: first.person ? undefined : text,
  };
};

/** @param {HubDeps} deps - Leader
 * @param {Pending[]} items - Due items
 * @param {typeof sendOutboxDm} send - Guarded private delivery
 * @returns {Promise<boolean>} Delivery succeeded
 */
const submit = async (deps, items, send) => {
  const { runtime, person } = items[0];
  const message = digest(items);
  const originals = items.map(item => item.message);
  if (!person) {
    const result = { pending: false, retryAt: null, sent: 0 };
    const refused = await postNotice(deps, runtime, {
      message,
      done: new Set(),
      result,
      originals,
    });
    if (refused) {
      for (const item of items) {
        item.done.add(`refused:${runtime.id}`);
      }
    }
    return result.sent > 0;
  }
  const slot = takeBudget(deps, message, runtime);
  if (slot.nextAt !== null) {
    return false;
  }
  const outcome = await send(deps, runtime, person, { message, originals });
  if (slot.budget && outcome !== 'sent') {
    deps.hub.limiter.release(slot.budget);
  }
  return outcome === 'sent';
};

/** Batch only deliveries that share a route. Web history also needs the same
 * visibility metadata on every line.
 * @param {HubDeps} deps - Leader
 * @param {Pending[]} pending - This pass's deferred notices
 * @param {typeof sendOutboxDm} send - Guarded private delivery
 */
export const flushDigests = async (deps, pending, send) => {
  const groups = Map.groupBy(
    pending,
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
  for (const items of groups.values()) {
    const first = items[0];
    const ready =
      !silent(deps) &&
      (first.frequency === 'immediate' || items.some(item => due(deps, item)));
    let sent = false;
    if (ready) {
      sent = await submit(deps, items, send);
    }
    for (const { message, done, target, result } of items) {
      if (sent) {
        done.add(target);
        await remember(deps, message, target);
      } else {
        retryAt(
          result,
          (Math.floor(deps.clock.now() / MINUTE_MS) + 1) * MINUTE_MS
        );
      }
    }
  }
};
