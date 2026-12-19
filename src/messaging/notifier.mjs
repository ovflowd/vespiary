import { hasErrorCode } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { may, effectivePermissions } from '#services/permissions.mjs';

import { DELIVERY_RETRY_MS } from './constants.mjs';
import { identityOn } from './model.mjs';
import { retryAt, sendToGroup, takeBudget } from './notifier-group.mjs';
import { canUseWebChat } from './web-chat.mjs';

/** @import { Person } from '#services/types.d.ts' */
/**
 * @import {
 *   ChannelRuntime,
 *   Delivery,
 *   DeliveryResult,
 *   HubDeps,
 *   OutboundMessage,
 * } from './types.d.ts'
 */

/** @typedef {'sent' | 'skip' | 'failed' | 'refused'} DmOutcome */

/**
 * Records the approval reference without forwarding private text as reply context.
 *
 * @param {HubDeps} deps - Notifier dependencies
 * @param
 * {{ runtime: ChannelRuntime, person: Person, message: OutboundMessage, messageId: string }}
 * sent - The send
 * @returns {Promise<void>}
 */
const recordDm = async ({ hub, log }, sent) => {
  const { runtime, message, messageId } = sent;

  try {
    await hub.recordSent(runtime, message, messageId, { dm: true });
  } catch (error) {
    log.warn(
      { err: error, channel: runtime.id },
      'private message sent but not recorded'
    );
  }
};

/**
 * Sends a message privately to one person over one channel.
 *
 * @param {HubDeps} deps - Notifier dependencies
 * @param {ChannelRuntime} runtime - The channel
 * @param {Person} person - The recipient
 * @param {OutboundMessage} message - The message
 * @returns {Promise<DmOutcome>} Skip when the channel cannot reach them
 * privately at all
 */
export const dmOn = async (deps, runtime, person, message) => {
  const platformId = identityOn(person, runtime.config.platform);

  if (!platformId || !runtime.config.dm) {
    return 'skip';
  }

  if (!runtime.platform) {
    return 'failed';
  }

  if (runtime.platform.platform === 'web' && !canUseWebChat(person)) {
    return 'skip';
  }

  const plain = message.kind === 'info' && !message.title;
  const text = deps.hub.format(runtime, { ...message, header: !plain });
  let sent;

  try {
    sent = await runtime.platform.sendDm({
      to: platformId,
      text: scrubText(text, Infinity),
      requiredRoles: message.recipientRoles?.[person.id],
      ownerOnly: message.ownerOnly,
      projectId: message.projectId,
      approvalId: message.approvalId,
      kind: message.kind,
      ref: message.ref,
    });
  } catch (error) {
    if (hasErrorCode(error, 'E_FORBIDDEN')) {
      deps.log.info(
        { channel: runtime.id, person: person.name },
        'private message refused'
      );

      return 'refused';
    }

    runtime.stats.failed += 1;
    deps.log.warn(
      { err: error, channel: runtime.id },
      'private message failed'
    );

    return 'failed';
  }

  runtime.stats.sent += 1;
  await recordDm(deps, { runtime, person, message, messageId: sent.messageId });

  return 'sent';
};

/**
 * The channels that may reach a person privately: the dashboard chat only for
 * someone no chat app reaches, so a refused DM still falls back to a group
 * mention for everyone else.
 *
 * @param {Person} person - The recipient
 * @param {ChannelRuntime[]} runtimes - The channels, in order
 * @returns {ChannelRuntime[]} Those to try
 */
const privateRoutes = (person, runtimes) => {
  const apps = runtimes.filter(
    runtime => String(runtime.config.platform) !== 'web'
  );
  const reached = apps.some(runtime =>
    identityOn(person, runtime.config.platform)
  );

  return reached ? apps : runtimes;
};

/**
 * @param {HubDeps} deps - Notifier dependencies
 * @param {Person} person - The recipient
 * @param {OutboundMessage} message - The message
 * @param {ChannelRuntime[]} runtimes - The channels, in order
 * @returns {Promise<ChannelRuntime[]>} Routes allowed for this message
 */
const allowedRoutes = async (deps, person, message, runtimes) => {
  const routes = privateRoutes(person, runtimes);
  if (message.kind !== 'approval') {
    return routes;
  }
  if (!message.ref) {
    return [];
  }
  const approval = await deps.services.approvals.get(message.ref);
  const project = await deps.services.approvals.projectOf(approval);
  return routes.filter(runtime =>
    may(person, 'approve', { project, chatKind: 'dm', channelId: runtime.id })
  );
};

/**
 * Sends a message privately to one person, on the first channel that reaches
 * them.
 *
 * @param {HubDeps} deps - Notifier dependencies
 * @param {Person} person - The recipient
 * @param {OutboundMessage} message - The message
 * @param {{runtimes: ChannelRuntime[],result?: DeliveryResult}} route - Channels and explicit DM retry state
 * @returns {Promise<'sent' | 'failed' | 'refused' | 'limited'>} Failed when a channel may
 * still reach them later
 */
const dmPerson = async (deps, person, message, { runtimes, result }) => {
  const routes = await allowedRoutes(deps, person, message, runtimes);
  let failed = false;

  for (const runtime of routes) {
    const slot =
      result && runtime.config.dm && identityOn(person, runtime.config.platform)
        ? takeBudget(deps, message, runtime)
        : null;
    if (result && slot && slot.nextAt !== null) {
      retryAt(result, slot.nextAt);
      return 'limited';
    }
    const outcome = await dmOn(deps, runtime, person, message);
    if (slot?.budget && outcome !== 'sent') {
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
 * @param {string} [target] - Separate retry keys for web copies and explicit DMs
 * @returns {Promise<void>}
 */
const deliverPrivately = async (deps, delivery, target = 'dm') => {
  const { message, done, runtimes, people, result } = delivery;

  for (const person of people) {
    const key = `${target}:${person.id}`;
    if (done.has(key)) {
      continue;
    }

    const outcome = await dmPerson(deps, person, message, {
      runtimes,
      result: target === 'dm' ? result : undefined,
    });
    if (outcome === 'limited') {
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
 * Sends a question (and, when approvals go to DMs, an approval) privately to
 * the recipients who prefer that.
 *
 * @param {HubDeps} deps - Notifier dependencies
 * @param {Delivery} delivery - What, to whom, and the outcome so far
 * @returns {Promise<Person[]>} Who has it privately now
 */
const deliverToPreferrers = async (deps, delivery) => {
  const { message, done, runtimes, people, result } = delivery;
  const settings = deps.hub.messagingSettings();
  const privateKind =
    message.kind === 'question' ||
    (message.kind === 'approval' && settings.approvals.inDm);
  /** @type {Person[]} */
  const privately = [];

  if (!privateKind) {
    return privately;
  }

  for (const person of people.filter(candidate => candidate.preferDm)) {
    done.add('private-copy');
    if (done.has(`dm:${person.id}`)) {
      privately.push(person);
      continue;
    }

    const outcome = await dmPerson(deps, person, message, { runtimes });

    if (outcome === 'sent') {
      done.add(`dm:${person.id}`);
      privately.push(person);
      result.sent += 1;
    }
  }

  return privately;
};

/**
 * The web channel has no group. Addressed notices go only to those threads.
 * Instance-wide updates can contain data from every project, so only owners
 * receive them. A group outcome belongs to its original channels.
 *
 * @param {HubDeps} deps - Notifier dependencies
 * @param {Delivery} delivery - The notification and its progress
 * @param {ChannelRuntime} runtime - The dashboard channel
 * @returns {Promise<void>}
 */
const deliverWeb = async (deps, delivery, runtime) => {
  const { message, people, done, result } = delivery;
  if (
    // The bell reads these events by ID with their original severity.
    message.alertEventId !== undefined ||
    Object.keys(message.replyTo).length ||
    (message.kind === 'approval' && !people.length)
  ) {
    return;
  }

  const recipients = people;
  const waiting = recipients.filter(
    person => !done.has(`web:${person.id}`) && canUseWebChat(person)
  );
  if (!waiting.length) {
    return;
  }

  const { budget, nextAt } = takeBudget(deps, message, runtime);
  if (nextAt !== null) {
    retryAt(result, nextAt);
    return;
  }

  const before = result.sent;
  await deliverPrivately(
    deps,
    { ...delivery, runtimes: [runtime], people: waiting },
    'web'
  );

  if (budget && result.sent === before) {
    deps.hub.limiter.release(budget);
  }
};

/**
 * Recheck the pinned audience against current roles and project permissions.
 * @param {HubDeps} deps - Services
 * @param {OutboundMessage} input - Queued or immediate message
 * @returns {Promise<{message:OutboundMessage, people:Person[]}>} Authorized recipients
 */
const currentAudience = async (deps, input) => {
  let message = {
    ...input,
    text: scrubText(input.text, Infinity),
    title: input.title && scrubText(input.title, Infinity),
  };
  const everyone = await deps.services.people.list();
  let people = everyone.filter(person => {
    const roles = message.recipientRoles?.[person.id];
    if (roles && !person.roles.some(role => roles.includes(role))) {
      return false;
    }
    return message.ownerOnly
      ? person.roles.includes('owner') &&
          (!message.to.length || message.recipientIds?.includes(person.id))
      : message.recipientIds?.includes(person.id);
  });
  if (message.kind === 'approval' && message.ref) {
    const approval = await deps.services.approvals.get(message.ref);
    const project = await deps.services.approvals.projectOf(approval);
    people = people.filter(person => may(person, 'approve', { project }));
    message = { ...message, approvalId: approval.id, projectId: project?.id };
  }
  if (message.projectId && message.kind !== 'approval') {
    const project = await deps.services.projects.get(message.projectId);
    people = people.filter(person => {
      const { projects } = effectivePermissions(person);
      return (
        projects === null ||
        projects.includes(project.id) ||
        projects.includes(project.name)
      );
    });
  }
  return { message, people };
};

/**
 * Creates the notifier, which fans one message out to the channels: groups get
 * it with @-mentions of only the named people; DMs go to a person once (on the
 * first channel that reaches them). A question for someone who prefers DMs is
 * sent privately. The group gets only a receipt or a neutral mention.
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
    const { message, people } = await currentAudience(deps, input);
    const runtimes = deps.hub
      .runtimes()
      .filter(runtime => !message.channel || runtime.id === message.channel);
    /** @type {Delivery} */
    const delivery = {
      message,
      done,
      runtimes,
      people,
      result: { pending: false, retryAt: null, sent: 0 },
    };

    const web = runtimes.find(
      runtime => String(runtime.config.platform) === 'web'
    );
    if (web) {
      const targets = message.dm
        ? people.filter(person => privateRoutes(person, runtimes).includes(web))
        : people;
      await deliverWeb(deps, { ...delivery, people: targets }, web);
      delivery.runtimes = runtimes.filter(runtime => runtime !== web);
      if (message.dm) {
        delivery.people = people.filter(person => !targets.includes(person));
      }
    }
    if (message.dm) {
      await deliverPrivately(deps, delivery);
      return delivery.result;
    }
    if (message.ownerOnly && !message.to.length) {
      delivery.people = [];
    }
    const privately = await deliverToPreferrers(deps, delivery);
    const rest = delivery.people.filter(person => !privately.includes(person));

    // A neutral group receipt cannot carry the question to the other addressees.
    if (message.kind === 'question' && done.has('private-copy')) {
      await deliverPrivately(deps, {
        ...delivery,
        people: rest.filter(person => !person.preferDm),
      });
    }

    for (const runtime of delivery.runtimes) {
      await sendToGroup(deps, { delivery, runtime, privately, rest });
    }

    return delivery.result;
  },
});
