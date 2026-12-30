import { scrubText } from '#core/scrub.mjs';
import { isDecision } from '#services/decision-input.mjs';
import { listensTo } from '#services/permissions.mjs';

import { flushDigests } from './chat-digest.mjs';
import { DELIVERY_RETRY_MS } from './constants.mjs';
import { dmOn, guardDispatch, verifiedDestination } from './direct-message.mjs';
import { postNotice, postsToGroup } from './group-notices.mjs';
import { identityOn } from './model.mjs';
import { currentAudience } from './notification-audience.mjs';
import { retryAt, takeBudget } from './notification-budget.mjs';
import { schedule, remember, silent } from './schedule.mjs';

/** @import { Batch, Pending } from './schedule.mjs' */
/** @import { DmOutcome } from './direct-message.mjs' */
/** @import { Person } from '#services/types.d.ts' */
/**
 * @import {
 *   ChannelRuntime,
 *   DeliveryResult,
 *   HubDeps,
 *   OutboundMessage,
 * } from './types.d.ts'
 */
/**
 * @typedef {{
 * message: OutboundMessage, done: Set<string>, runtimes: ChannelRuntime[],
 * people: Person[], result: DeliveryResult, batch?: Batch
 * }} Delivery
 */

/**
 * Try linked chat apps before the dashboard's private thread.
 *
 * @param {Person} person - The recipient
 * @param {ChannelRuntime[]} runtimes - The channels, in order
 * @returns {ChannelRuntime[]} Those to try
 */
const privateRoutes = (person, runtimes) => {
  const apps = runtimes.filter(
    runtime => String(runtime.config.platform) !== 'web' && runtime.config.dm
  );
  const reached = apps.some(runtime =>
    identityOn(person, runtime.config.platform)
  );

  return reached
    ? [
        ...apps,
        ...runtimes.filter(
          runtime => String(runtime.config.platform) === 'web'
        ),
      ]
    : runtimes;
};

/**
 * @param {OutboundMessage} message - Pending delivery
 * @param {Person} person - Current recipient
 * @param {ChannelRuntime[]} runtimes - Available channels
 * @returns {ChannelRuntime[]} The runtimes eligible to deliver to the recipient.
 */
const allowedRoutes = (message, person, runtimes) => {
  const progress = ['progress', 'brief'].includes(message.kind);
  return privateRoutes(person, runtimes).filter(
    runtime =>
      runtime.config.dm &&
      identityOn(person, runtime.config.platform) &&
      (!progress || runtime.config.progress) &&
      (!message.alertEventId || String(runtime.config.platform) !== 'web') &&
      listensTo(person, { chatKind: 'dm', channelId: runtime.id })
  );
};

/**
 * Revalidate the queued audience when the transport is ready to submit.
 * @param {HubDeps} deps - Notifier dependencies
 * @param {ChannelRuntime} runtime - The destination channel
 * @param {Person} person - The prepared recipient
 * @param {{message:OutboundMessage,originals?:OutboundMessage[]}} notice - Prepared message and its sources
 * @returns {Promise<DmOutcome>} The delivery or refusal outcome.
 */
export const sendOutboxDm = async (
  deps,
  runtime,
  person,
  { message, originals = [message] }
) => {
  let confirmedTo;
  if (message.kind === 'test') {
    confirmedTo = await verifiedDestination(
      deps.services,
      person,
      runtime.config
    );
    if (!confirmedTo) {
      return 'refused';
    }
  }
  const dispatch = guardDispatch(deps, {
    confirmedTo,
    person,
    runtime,
    projectIds: originals.flatMap(item =>
      item.projectId ? [item.projectId] : []
    ),
    /** @returns {boolean} Whether scheduled delivery is still permitted. */
    allowedNow: () => !message.category || !silent(deps),
    /**
     * Resolve the current recipient for the same project.
     * @returns {Promise<Person | undefined>} The live recipient when project access still permits delivery.
     */
    async authorize() {
      for (const item of originals.slice(1)) {
        const live = await currentAudience(deps, item, person.id);
        if (!live?.people.length || live.message.projectId !== item.projectId) {
          return;
        }
      }
      const fresh = await currentAudience(deps, originals[0], person.id);
      const allowed = fresh?.people[0];
      if (
        !allowed ||
        fresh?.message.projectId !== message.projectId ||
        !originals.every(item => allowedRoutes(item, allowed, [runtime]).length)
      ) {
        return;
      }
      return allowed;
    },
  });
  return dmOn(deps, runtime, person, { ...message, dispatch, confirmedTo });
};

/**
 * Sends a message privately to one person, on the first channel that reaches
 * them.
 *
 * @param {HubDeps} deps - Notifier dependencies
 * @param {Person} person - The recipient
 * @param {OutboundMessage} message - The message
 * @param {Delivery} route - Channels and explicit DM retry state
 * @returns {Promise<'sent' | 'failed' | 'refused' | 'limited' | 'skip'>} Failed when a channel may
 * still reach them later
 */
const dmPerson = async (
  deps,
  person,
  message,
  { runtimes, result, batch, done }
) => {
  const routes = allowedRoutes(message, person, runtimes);
  let failed = false;

  for (const [index, runtime] of routes.entries()) {
    const current = await currentAudience(deps, message, person.id);
    if (!current) {
      result.obsolete = true;
      result.pending = false;
      result.retryAt = null;
      return 'skip';
    }
    const [latest] = current.people;
    if (!latest) {
      return 'skip';
    }
    if (!allowedRoutes(current.message, latest, [runtime]).length) {
      continue;
    }
    const target = `dm:${person.id}`;
    const { approval } = current;
    const action = await schedule(deps, batch, {
      runtime,
      alternatives: routes.slice(index + 1),
      person: latest,
      message: current.message,
      decision: approval && isDecision(approval) ? approval : undefined,
      target,
      result,
      done,
    });
    if (action === 'skip') {
      continue;
    }
    if (action === 'queued') {
      return 'skip';
    }
    const slot = takeBudget(deps, [message], runtime);
    if (slot.nextAt !== null) {
      retryAt(result, slot.nextAt);
      return 'limited';
    }
    const outcome = await sendOutboxDm(deps, runtime, latest, {
      message: current.message,
    });
    if (outcome !== 'sent') {
      slot.release();
    }

    if (outcome === 'sent') {
      await remember(deps, message, target);
      return 'sent';
    }

    failed ||= outcome === 'failed';
  }

  return failed ? 'failed' : 'refused';
};

/**
 * Delivers a private message to every recipient.
 *
 * @param {HubDeps} deps - Notifier dependencies
 * @param {Delivery} delivery - What, to whom, and the outcome so far
 * @returns {Promise<void>}
 */
const deliverPrivately = async (deps, delivery) => {
  const { message, done, people, result } = delivery;

  for (const person of people) {
    const key = `dm:${person.id}`;
    if (done.has(key) || done.has(`web:${person.id}`)) {
      continue;
    }

    const outcome = await dmPerson(deps, person, message, delivery);
    if (result.obsolete) {
      return;
    }
    if (outcome === 'limited' || outcome === 'skip') {
      continue;
    }
    if (outcome === 'sent') {
      done.add(key);
      result.sent += 1;
    } else if (outcome === 'failed') {
      retryAt(result, deps.clock.now() + DELIVERY_RETRY_MS);
    } else {
      deps.log.warn(
        { person: person.name },
        'no channel can reach this person privately'
      );
    }
  }
};

/**
 * Send public summaries to opted-in groups. Only private routes may carry
 * the complete, scoped message.
 *
 * @param {HubDeps} deps - Notifier dependencies
 * @returns {{deliver:(message:OutboundMessage,done:Set<string>,batch?:Batch)=>Promise<DeliveryResult>, flush:(items:Pending[])=>Promise<void>}} Immediate and deferred delivery
 */
export const createNotifier = deps => ({
  /** @param {Pending[]} items - Deferred notices
   * @returns {Promise<void>} Resolves after all due digests. */
  flush: items => flushDigests(deps, items, sendOutboxDm),
  /**
   * Delivers a message to every target not in `done` yet.
   *
   * @param {OutboundMessage} input - The message
   * @param {Set<string>} done - Delivered targets; updated in place
   * @param {Batch} [batch] - Deferred notices
   * @returns {Promise<DeliveryResult>} What was sent and whether to try again
   */
  async deliver(input, done, batch) {
    const current = await currentAudience(deps, {
      ...input,
      text: scrubText(input.text, Infinity),
      title: input.title && scrubText(input.title, Infinity),
    });
    if (!current) {
      return { pending: false, retryAt: null, sent: 0, obsolete: true };
    }
    const { message, people } = current;
    const runtimes = deps.hub
      .runtimes()
      .filter(runtime => !message.channel || runtime.id === message.channel);
    /** @type {Delivery} */
    const delivery = {
      message,
      done,
      batch,
      runtimes: [],
      people,
      result: { pending: false, retryAt: null, sent: 0 },
    };

    for (const runtime of runtimes) {
      let privately =
        done.has(`refused:${runtime.id}`) || !postsToGroup(message, runtime);
      if (!privately && people.length) {
        const target = `group:${runtime.id}`;
        if (done.has(target)) {
          continue;
        }
        const action = await schedule(deps, batch, {
          runtime,
          message,
          target,
          result: delivery.result,
          done,
        });
        if (action === 'queued') {
          continue;
        }
        privately = action === 'skip';
        if (!privately) {
          const outcome = await postNotice(deps, runtime, delivery);
          privately = outcome === 'refused';
          if (done.has(target)) {
            await remember(deps, message, target);
          }
        }
      }
      if (privately) {
        delivery.runtimes.push(runtime);
      }
    }
    await deliverPrivately(deps, delivery);
    return delivery.result;
  },
});
