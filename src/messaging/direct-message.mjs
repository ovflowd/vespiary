import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';

import { isGranted } from '#access/groups.mjs';
import { can, matchesRoles, projectResource } from '#access/index.mjs';
import { forbidden, hasErrorCode, unavailable } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { listensTo, may } from '#services/permissions.mjs';
import { readableProjects, seesProject } from '#services/read-scope.mjs';

import { mayChangeJobs } from './command-access.mjs';
import { identityOn } from './model.mjs';
import { canUseWebChat, channelsWithWeb } from './web-chat.mjs';

/**
 * @import {
 *   NotificationVisibility,
 *   Person,
 *   Services,
 * } from '#services/types.d.ts'
 */
/** @import { ChannelConfig, ChannelRuntime, HubDeps, MessagingSettings, OutboundMessage, PlatformMessage, ReplyOptions } from './types.d.ts' */

/**
 * @param {Services} services - Current identities
 * @param {Person} person - Recipient
 * @param {ChannelConfig} config - Bot to use for private delivery
 * @returns {Promise<string | null>} The confirmed private account.
 */
export const verifiedDestination = async (services, person, config) => {
  const { platform, id: channelId } = config;
  if (String(platform) === 'web') {
    return identityOn(person, platform);
  }
  return services.people.verifiedDm(person, platform, {
    channelId,
    id: identityOn(person, platform),
  });
};

/** @param {Person} person - Current recipient
 * @param {ChannelConfig} config - Bot to use for private delivery
 * @returns {boolean} Whether the current chat grants permit private messages
 */
export const permitsPrivateChat = (person, config) =>
  config.enabled &&
  config.dm &&
  listensTo(person, { channelId: config.id, chatKind: 'dm' }) &&
  (String(config.platform) !== 'web' || canUseWebChat(person));

/** @import { DirectMessage, DispatchDm } from './direct-message.d.ts' */

/**
 * A queued submission must still target the channel that prepared it.
 * @param {HubDeps['hub']} hub - Running channels
 * @param {ChannelRuntime} runtime - Channel that prepared the message
 * @param {{config: ChannelConfig, platform: ChannelRuntime['platform']}} snapshot - Prepared connection
 * @param {MessagingSettings} settings - Current channel settings
 * @returns {boolean} Whether the original private route is still active
 */
const samePrivateChannel = (hub, runtime, snapshot, settings) => {
  const configured = channelsWithWeb(settings).find(
    bot => bot.id === runtime.id
  );
  return Boolean(
    configured?.enabled &&
    configured.dm &&
    isDeepStrictEqual(configured, snapshot.config) &&
    hub.runtime(runtime.id) === runtime &&
    runtime.platform === snapshot.platform &&
    !runtime.manualDown
  );
};

/**
 * Check the destination and current authorization under the same lock used
 * to start the submission. Transport I/O completes outside that transaction.
 * @param {HubDeps} deps - Leader messaging
 * @param {{person: Person, runtime: ChannelRuntime, projectIds: string[] | null,
 * authorize: () => Promise<Person | undefined>, allowedNow?: () => boolean,
 * digest?: boolean, destination?: string, confirmedTo?: string}} target - Prepared delivery
 * @returns {DispatchDm} The guard invoked for each transport attempt
 */
export const guardDispatch = (
  { hub, services },
  {
    person,
    runtime,
    projectIds,
    authorize,
    allowedNow,
    digest,
    destination,
    confirmedTo,
  }
) => {
  const { config, platform } = runtime;
  const snapshot = { config, platform };
  const address = {
    identity: identityOn(person, config.platform),
    destination,
    confirmedTo,
  };

  return async send => {
    const outsideTransaction = AsyncLocalStorage.snapshot();
    const started = await services.withNotificationLock(
      person.id,
      projectIds,
      async () => {
        const settings = await services.settings.get('messaging');
        const latest = await authorize();
        const sameAddress = await matchesPrivateDestination(
          services,
          latest,
          config,
          address
        );
        const active = await hub.leading();
        if (!active) {
          return 'interrupted';
        }
        if (
          !latest ||
          !sameAddress ||
          !samePrivateChannel(hub, runtime, snapshot, settings) ||
          !permitsPrivateChat(latest, config) ||
          allowedNow?.() === false
        ) {
          return;
        }
        if (String(config.platform) === 'web') {
          const outcome = await send();
          return { outcome };
        }
        return startTransport(send, outsideTransaction);
      },
      digest
    );
    return submitted(started);
  };
};

/**
 * @template T
 * @param {() => Promise<T>} send - Authorized transport submission
 * @param {ReturnType<typeof AsyncLocalStorage.snapshot>} outsideTransaction - Context for transport I/O
 * @returns {{outcome:Promise<T>}} Submission boxed to keep external I/O outside the lock
 */
const startTransport = (send, outsideTransaction) => {
  const outcome = outsideTransaction(send);
  void Promise.allSettled([outcome]);
  return { outcome };
};

/**
 * @template T
 * @param {'interrupted' | {outcome:T | Promise<T>} | undefined} started - Result of the submission guard
 * @returns {Promise<T>} The submission outcome
 */
const submitted = async started => {
  if (started === 'interrupted') {
    throw unavailable('Messaging delivery is interrupted');
  }
  if (!started) {
    throw forbidden('Private delivery is no longer authorized');
  }
  return started.outcome;
};

/**
 * @param {Services} services - Current identities
 * @param {Person | undefined} person - Live recipient
 * @param {ChannelConfig} config - Current bot
 * @param {{identity:string|null,destination?:string,confirmedTo?:string}} target - Prepared addresses
 * @returns {Promise<boolean>} Whether this submission still targets the same account
 */
const matchesPrivateDestination = async (services, person, config, target) => {
  if (!person) {
    return false;
  }
  if (target.destination) {
    return ownsDestination(person, config.platform, target.destination);
  }
  if (identityOn(person, config.platform) !== target.identity) {
    return false;
  }
  if (!target.confirmedTo) {
    return true;
  }
  const confirmed = await verifiedDestination(services, person, config);
  return confirmed === target.confirmedTo;
};

/** @param {Person} person - Live recipient
 * @param {ChannelConfig['platform']} platform - Destination platform
 * @param {string | null} destination - Prepared address
 * @returns {boolean} Whether the destination is still verified for this person.
 */
const ownsDestination = (person, platform, destination) =>
  Boolean(
    destination &&
    (identityOn(person, platform) === destination ||
      person.identities[platform]?.includes(destination))
  );

/**
 * Read the recipient by immutable id, even when their name has changed.
 * @param {Services} services - People directory
 * @param {string | null} id - Recipient id
 * @returns {Promise<Person | null>} The person if still registered
 */
export const lookupRecipient = async (services, id) => {
  if (!id) {
    return null;
  }
  try {
    return await services.people.get(id, { idOnly: true });
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }
    throw error;
  }
};

/** @param {Person} person - Current recipient
 * @param {NotificationVisibility} visibility - Required grants
 * @param {boolean} deferred - Whether the reply answers a request
 * @returns {boolean} Whether the recipient may receive the reply at submission time.
 */
const canReceiveReply = (person, visibility, deferred) => {
  const { ownerOnly, requiredRoles, requiredPermission } = visibility;
  if (ownerOnly && !can(person, 'instance.owner')) {
    return false;
  }
  if (requiredRoles?.length && !matchesRoles(person, requiredRoles)) {
    return false;
  }
  if (requiredPermission === 'queue') {
    return may(person, 'queue');
  }
  if (requiredPermission === 'operate') {
    return mayChangeJobs(person);
  }
  if (requiredPermission === 'job.approve' && !visibility.projectId) {
    return (
      can(person, requiredPermission, { scope: 'system' }) ||
      isGranted(person, 'manage', null)
    );
  }
  if (requiredPermission) {
    return can(person, requiredPermission);
  }
  return !deferred || can(person, 'chat.ask') || may(person, 'request');
};

/**
 * Whether a person has what a reply needs in one project it is about. Having
 * it in another one does not count.
 * @param {Person} person - Current recipient
 * @param {NotificationVisibility['requiredPermission']} permission - Required grant
 * @param {{id:string,name:string}} project - The project
 * @returns {boolean} Whether the person has the permission there.
 */
const holdsIn = (person, permission, project) => {
  if (!permission) {
    return true;
  }
  if (permission === 'operate') {
    return mayChangeJobs(person, { project });
  }
  return permission === 'queue'
    ? may(person, 'queue', { project })
    : can(person, permission, projectResource(project));
};

/**
 * Guard a chat reply at every submission attempt, including adapter retries.
 * @param {HubDeps} deps - Current resources and channel state
 * @param {{ person: Person, runtime: ChannelRuntime, destination: string,
 * visibility?: NotificationVisibility,
 * deferred?: boolean }} reply - Prepared reply
 * @returns {DispatchDm} Submission guard
 */
export const guardReply = (
  deps,
  { person, runtime, destination, visibility = {}, deferred = false }
) => {
  const { services } = deps;
  const { projectId, requiredProjects = [] } = visibility;
  const projectIds = [
    ...new Set(projectId ? [projectId, ...requiredProjects] : requiredProjects),
  ];
  return guardDispatch(deps, {
    person,
    runtime,
    destination,
    projectIds,
    /**
     * Recheck command visibility and permission to participate in the thread.
     * @returns {Promise<Person | undefined>} The live recipient when delivery is authorized.
     */
    async authorize() {
      const latest = await lookupRecipient(services, person.id);
      if (!latest || !canReceiveReply(latest, visibility, deferred)) {
        return;
      }
      const projects = await readableProjects(services.projects, latest);
      for (const id of projectIds) {
        const project = await services.projects.find(id, { idOnly: true });
        if (
          !project ||
          !seesProject(projects, id) ||
          !holdsIn(latest, visibility.requiredPermission, project)
        ) {
          return;
        }
      }
      return latest;
    },
  });
};

/**
 * @param {ReplyOptions['visibility']} visibility - Access needed to read the reply
 * @returns {boolean} Whether the reply must satisfy an explicit access scope.
 */
const scopedReply = visibility =>
  [
    visibility?.requiredPermission,
    visibility?.projectId,
    visibility?.requiredProjects?.length,
    visibility?.requiredRoles?.length,
    visibility?.ownerOnly,
    visibility?.approvalId,
  ].some(Boolean);

/**
 * Submit a reply to the linked sender or return a generic group prompt.
 * @param {HubDeps} deps - Current resources and channel state
 * @param {{runtime:ChannelRuntime, message:PlatformMessage, body:string, options:ReplyOptions}} reply - Reply destination and content
 */
export const submitChatReply = async (
  deps,
  { runtime, message, body, options }
) => {
  const { platform } = runtime;
  /**
   * @param {string} text - A line of Vespiary's own
   * @returns {string} It, as every reply looks
   */
  const formatted = text => deps.hub.format(runtime, { kind: 'reply', text });
  if (!platform) {
    throw unavailable('Messaging delivery is interrupted');
  }
  const direct = message.chatKind === 'dm';
  const { person, visibility } = options;
  const scoped = scopedReply(visibility);
  const privateReply = options.private || scoped;
  if (!direct && (!privateReply || !runtime.config.dm || !person)) {
    await platform.sendGroup({
      text: privateReply
        ? formatted('Open a private chat for this answer.')
        : body,
      replyTo: message.messageId,
    });
    return;
  }
  if (scoped && !person) {
    throw forbidden('Private delivery needs a linked recipient');
  }
  if (!direct && !options.private) {
    await platform.sendGroup({
      text: formatted('This answer is private.'),
      replyTo: message.messageId,
    });
  }
  const to = message.sender.platformId;
  const dispatch =
    person &&
    guardReply(deps, {
      person,
      runtime,
      destination: to,
      visibility,
    });
  await platform.sendDm({
    ...visibility,
    dispatch,
    to,
    chatId: direct ? message.chatId : null,
    sourceMessageId: message.messageId,
    text: body,
  });
};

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
 * @param {OutboundMessage & { dispatch?: DispatchDm, confirmedTo?: string }} input - Message and optional dispatch guard
 * @returns {Promise<DmOutcome>} Skip when the channel cannot reach them
 * privately at all
 */
export const dmOn = async (
  deps,
  runtime,
  person,
  { dispatch, confirmedTo, ...message }
) => {
  const platformId = identityOn(person, runtime.config.platform);

  if (!platformId || !runtime.config.dm) {
    return 'skip';
  }

  if (message.kind === 'test' && !confirmedTo) {
    return 'refused';
  }

  if (!runtime.platform) {
    return 'failed';
  }

  if (runtime.platform.platform === 'web' && !canUseWebChat(person)) {
    return 'skip';
  }

  const text = deps.hub.format(runtime, message);
  let sent;

  try {
    sent = await runtime.platform.sendDm({
      dispatch,
      to: confirmedTo ?? platformId,
      text: scrubText(text, Infinity),
      notificationKeys: message.notificationKeys,
      requiredRoles: message.recipientRoles?.[person.id],
      ownerOnly: message.ownerOnly,
      requiredPermission: /** @type {DirectMessage['requiredPermission']} */ (
        message.requiredPermission
      ),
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
