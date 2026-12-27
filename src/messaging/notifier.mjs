import { scrubText } from '#core/scrub.mjs';
import { listensTo } from '#services/permissions.mjs';

import { DELIVERY_RETRY_MS } from './constants.mjs';
import { dmOn, guardDispatch, verifiedDestination } from './direct-message.mjs';
import { postNotice, postsToGroup } from './group-notices.mjs';
import { identityOn } from './model.mjs';
import { currentAudience } from './notification-audience.mjs';
import { retryAt, takeBudget } from './notification-budget.mjs';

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
 * people: Person[], result: DeliveryResult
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
 * @param {OutboundMessage} message - The prepared message
 * @returns {Promise<DmOutcome>} The delivery or refusal outcome.
 */
const sendOutboxDm = (deps, runtime, person, message) => {
  const dispatch = guardDispatch(deps, {
    person,
    runtime,
    projectIds: message.projectId ? [message.projectId] : null,
    /**
     * Resolve the current recipient for the same project.
     * @returns {Promise<Person | undefined>} The live recipient when project access still permits delivery.
     */
    async authorize() {
      const fresh = await currentAudience(deps, message, person.id);
      const allowed = fresh?.people[0];
      if (!allowed || fresh?.message.projectId !== message.projectId) {
        return;
      }
      if (message.kind === 'test') {
        const verified = await verifiedDestination(
          deps.services,
          allowed,
          runtime.config
        );
        if (!verified) {
          return;
        }
      }
      return allowed;
    },
  });
  return dmOn(deps, runtime, person, { ...message, dispatch });
};

/**
 * Sends a message privately to one person, on the first channel that reaches
 * them.
 *
 * @param {HubDeps} deps - Notifier dependencies
 * @param {Person} person - The recipient
 * @param {OutboundMessage} message - The message
 * @param {{runtimes: ChannelRuntime[],result: DeliveryResult}} route - Channels and explicit DM retry state
 * @returns {Promise<'sent' | 'failed' | 'refused' | 'limited' | 'skip'>} Failed when a channel may
 * still reach them later
 */
const dmPerson = async (deps, person, message, { runtimes, result }) => {
  const routes = allowedRoutes(message, person, runtimes);
  let failed = false;

  for (const runtime of routes) {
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
    const slot = takeBudget(deps, message, runtime);
    if (slot.nextAt !== null) {
      retryAt(result, slot.nextAt);
      return 'limited';
    }
    const outcome = await sendOutboxDm(deps, runtime, latest, current.message);
    if (slot.budget && outcome !== 'sent') {
      deps.hub.limiter.release(slot.budget);
    }

    if (outcome === 'sent') {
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
  const { message, done, runtimes, people, result } = delivery;

  for (const person of people) {
    const key = `dm:${person.id}`;
    if (done.has(key) || done.has(`web:${person.id}`)) {
      continue;
    }

    const outcome = await dmPerson(deps, person, message, {
      runtimes,
      result,
    });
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
 * @returns
 * {{ deliver: (message: OutboundMessage, done: Set<string>) => Promise<DeliveryResult> }}
 * The notifier
 */
export const createNotifier = deps => ({
  /**
   * Delivers a message to every target not in `done` yet.
   *
   * @param {OutboundMessage} input - The message
   * @param {Set<string>} done - Delivered targets; updated in place
   * @returns {Promise<DeliveryResult>} What was sent and whether to try again
   */
  async deliver(input, done) {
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
      runtimes: [],
      people,
      result: { pending: false, retryAt: null, sent: 0 },
    };

    for (const runtime of runtimes) {
      let privately = !postsToGroup(message, runtime);
      if (!privately && people.length) {
        privately = await postNotice(deps, runtime, delivery);
      }
      if (privately) {
        delivery.runtimes.push(runtime);
      }
    }
    await deliverPrivately(deps, delivery);
    return delivery.result;
  },
});
