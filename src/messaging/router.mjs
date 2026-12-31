import { can } from '#access/index.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { nameUpdate } from '#services/identity-names.mjs';
import { listensTo, may } from '#services/permissions.mjs';

import { explainUnanswered, tryApproval } from './chat-approvals.mjs';
import { recordInbound } from './chat-audit.mjs';
import { forwardToOrchestrator } from './chat-forward.mjs';
import { linkAccount, phoneLinkAttempt } from './chat-link.mjs';
import { handleReaction } from './chat-reactions.mjs';
import { replyTo } from './chat-replies.mjs';
import { dispatchChatCommand } from './commands.mjs';
import { WEB_CHANNEL_ID } from './constants.mjs';
import { isBareAnswer, parseApprovalAnswer, parseCommand } from './intent.mjs';
import { notifyMentions } from './mentions.mjs';
import { platformMessageSchema } from './model.mjs';
import { settleSender } from './unnamed-senders.mjs';

/** @import { CommandContext } from './types.d.ts' */

/**
 * @import {
 *   Person,
 *   Platform as PersonPlatform,
 * } from '#services/types.d.ts'
 */
/**
 * @import {
 *   ChannelRuntime,
 *   Command,
 *   Inbound,
 *   PlatformMessage,
 *   Router,
 *   RouterDeps,
 *   Sender,
 * } from './types.d.ts'
 */

/**
 * Validates an inbound message; a malformed one is logged and dropped.
 *
 * @param {RouterDeps} deps - Logger
 * @param {ChannelRuntime} runtime - The channel
 * @param {unknown} raw - What the platform emitted
 * @returns {PlatformMessage | null} The message, or null when malformed
 */
const parseMessage = ({ log }, runtime, raw) => {
  const parsed = platformMessageSchema.safeParse(raw);

  if (parsed.success) {
    return /** @type {PlatformMessage} */ (parsed.data);
  }

  log.warn(
    { channel: runtime.id, issues: parsed.error.issues.length },
    'malformed inbound message dropped'
  );

  return null;
};

/**
 * Who sent a message: the person with that chat identity, or on the
 * dashboard chat the person themselves, whose session the server read the
 * sender from.
 *
 * @param {RouterDeps} deps - People access
 * @param {ChannelRuntime} runtime - The channel
 * @param {PlatformMessage} message - The message
 * @returns {Promise<Person | null>} The person, or null for a stranger or
 * someone removed since
 */
const senderOf = async ({ services }, runtime, message) => {
  const { platformId } = message.sender;

  if (runtime.id !== WEB_CHANNEL_ID) {
    return services.people.findByIdentity(
      /** @type {PersonPlatform} */ (runtime.config.platform),
      platformId
    );
  }

  try {
    return await services.people.get(platformId, { idOnly: true });
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }

    throw error;
  }
};

/**
 * @param {Command | null} command - The parsed command, if any
 * @param {PlatformMessage} message - What arrived
 * @returns {command is Command & {name:'link'}} Whether a link command was sent to the group
 */
const isGroupLink = (command, message) =>
  command?.name === 'link' && message.chatKind !== 'dm';

/**
 * Handles a message from someone no person is linked to: only `/link <code>` is
 * read, the rest is dropped unread.
 *
 * @param {RouterDeps} deps - Router dependencies
 * @param {Inbound} inbound - Channel and message
 * @param {Command | null} command - The parsed command, if any
 * @returns {Promise<void>}
 */
const fromStranger = async (deps, inbound, command) => {
  const { runtime, message } = inbound;

  if (command?.name === 'link') {
    await linkAccount(deps, inbound, command.args[0]);

    return;
  }

  // They were given the command to send, so say why forwarding it does nothing.
  if (
    message.forwarded.some(({ text }) => parseCommand(text)?.name === 'link')
  ) {
    await linkAccount(deps, inbound, undefined);

    return;
  }

  runtime.stats.droppedUnknown += 1;
  deps.log.debug(
    { channel: runtime.id, chatKind: message.chatKind },
    'message from an unknown sender dropped'
  );
};

/**
 * Drops a message from a known person in a chat their permissions leave out
 * (a DM for a group-only person, or another channel), unread like a
 * stranger's.
 *
 * @param {RouterDeps} deps - Logger
 * @param {Inbound} inbound - Channel and message
 * @param {Person} person - The sender
 * @returns {void}
 */
const outOfScope = (deps, { runtime, message }, person) => {
  runtime.stats.droppedUnknown += 1;
  deps.log.debug(
    { channel: runtime.id, chatKind: message.chatKind, person: person.name },
    "message outside the sender's chats dropped"
  );
};

/**
 * Runs a chat command and answers with its output.
 *
 * @param {RouterDeps} deps - Router dependencies
 * @param {Inbound & { person: Person }} inbound - Channel, message and sender
 * @param {Command} command - The parsed command
 * @returns {Promise<void>}
 */
const runCommand = async (deps, inbound, command) => {
  const { runtime, person } = inbound;

  if (command.name === 'link' && runtime.id === WEB_CHANNEL_ID) {
    await replyTo(
      deps,
      inbound,
      'No link code needed here: you are signed in.'
    );

    return;
  }

  if (command.name === 'link') {
    await linkAccount(deps, inbound, command.args[0]);

    return;
  }

  /** @type {CommandContext['visibility']} */
  const visibility = {};
  const output = await dispatchChatCommand(
    {
      services: deps.services,
      person,
      platform: runtime.config.platform,
      channelId: runtime.id,
      now: deps.clock.now(),
    },
    command,
    visibility
  );

  await replyTo(
    deps,
    inbound,
    output ??
      `Unknown command \`/${command.name}\`. Send \`/help\` for the list.`,
    {
      visibility,
      private: Boolean(
        visibility.requiredPermission ||
        visibility.projectId ||
        visibility.requiredProjects ||
        visibility.requiredRoles?.length ||
        visibility.ownerOnly
      ),
    }
  );
  runtime.stats.commands += 1;
  await recordInbound(deps, inbound, { handledAs: 'command', person });
};

/**
 * Tells someone who forwarded a command or an approval answer that it did
 * nothing: those words are somebody else's.
 *
 * @param {RouterDeps} deps - Router dependencies
 * @param {Inbound & { person: Person }} inbound - Channel, message and sender
 * @returns {Promise<void>}
 */
const explainForwarded = async (deps, inbound) => {
  const { runtime, message } = inbound;
  const asks = message.forwarded.some(
    ({ text }) =>
      isBareAnswer(text) ||
      (runtime.config.commands && parseCommand(text) !== null)
  );

  if (asks && !message.text) {
    await replyTo(
      deps,
      inbound,
      'That message was forwarded or came from another bot, so nothing in it was run or decided. If you want it, write it yourself.'
    );
  }
};

/**
 * Tells whether a message is for the orchestrator: every private message, and
 * group messages that mention the bot or quote one of its messages.
 *
 * @param {PlatformMessage} message - The message
 * @returns {boolean} True when it should be forwarded
 */
const addressed = message =>
  message.chatKind !== 'group' ||
  message.mentionsBot ||
  Boolean(message.quoted?.fromBot);

/**
 * Remembers the name a sender's message carries for their identity, so the
 * dashboard can show it. A failed write only loses the name. The dashboard
 * chat has no identity to name: its sender is the person.
 *
 * @param {RouterDeps} deps - Router dependencies
 * @param {Person} person - Who sent it
 * @param {ChannelRuntime} runtime - The channel it came in on
 * @param {Sender} sender - The sender, as the platform described them
 * @returns {Promise<void>}
 */
const learnName = async (deps, person, runtime, sender) => {
  if (runtime.id === WEB_CHANNEL_ID) {
    return;
  }

  const seen = {
    platform: /** @type {PersonPlatform} */ (runtime.config.platform),
    id: sender.platformId,
    displayName: sender.displayName,
    username: sender.username ?? null,
  };
  if (!nameUpdate(person.identityNames ?? {}, seen, deps.clock.now())) {
    return;
  }

  try {
    await deps.services.people.learnIdentityName(person.id, seen);
  } catch (error) {
    deps.log.debug({ err: error }, 'could not store a sender name');
  }
};

/**
 * A phone link carries an unverified alias until its directory answer arrives.
 * When commands are disabled, settle it like any other chat message.
 * @param {RouterDeps} deps - Services and logger
 * @param {Inbound & {person:Person}} inbound - Known sender
 * @returns {Promise<boolean>} Whether this sender can be handled
 */
const learnMessageName = async (deps, { runtime, message, person }) => {
  if (phoneLinkAttempt(runtime, message)) {
    if (runtime.config.commands) {
      return true;
    }
    const settled = await settleSender(deps, runtime, message);
    if (!settled) {
      runtime.stats.droppedUnknown += 1;
      return false;
    }
  }
  await learnName(deps, person, runtime, message.sender);
  return true;
};

/**
 * Handles one platform message. Answers, commands and links are handled at
 * once; a message for the orchestrator comes back as the work still to do
 * (downloads, transcription, the request), which the hub runs off the channel's
 * ordered lane.
 *
 * @param {RouterDeps} deps - Router dependencies
 * @param {ChannelRuntime} runtime - The channel
 * @param {unknown} raw - What the platform emitted
 * @returns {Promise<(() => Promise<void>) | undefined>} The forward still to
 * run, if any
 */
const handleMessage = async (deps, runtime, raw) => {
  runtime.stats.received += 1;

  const message = parseMessage(deps, runtime, raw);

  if (!message) {
    return undefined;
  }

  const person = await senderOf(deps, runtime, message);
  const command = parseCommand(message.text);

  // Whoever sends it to the group, and whatever they may do there.
  if (isGroupLink(command, message)) {
    await linkAccount(deps, { runtime, message }, command.args[0]);

    return undefined;
  }

  if (!person) {
    await fromStranger(deps, { runtime, message }, command);

    return undefined;
  }

  const sent = { runtime, message, person };
  const named = await learnMessageName(deps, sent);
  if (!named) {
    return undefined;
  }

  if (message.chatKind === 'dm' && !runtime.config.dm) {
    return undefined;
  }

  if (
    !listensTo(person, { chatKind: message.chatKind, channelId: runtime.id })
  ) {
    outOfScope(deps, { runtime, message }, person);

    return undefined;
  }

  const answer = parseApprovalAnswer(message.text, command);
  const answered = await tryApproval(deps, sent, answer);

  if (answered) {
    return undefined;
  }

  if (command && runtime.config.commands) {
    await runCommand(deps, sent, command);

    return undefined;
  }

  await explainForwarded(deps, sent);

  const forBot = addressed(message);

  await explainUnanswered(deps, sent, answer, forBot);

  if (!forBot) {
    return undefined;
  }

  if (!can(person, 'chat.ask') && !may(person, 'request')) {
    await replyTo(
      deps,
      sent,
      'Your messages do not go to the orchestrator here. Ask an owner if they should.'
    );

    return undefined;
  }

  if (runtime.id !== WEB_CHANNEL_ID) {
    await notifyMentions(deps, message.text, person.id);
  }

  return () => forwardToOrchestrator(deps, sent);
};

/**
 * Creates the router for everything that arrives from a chat: who sent it, then
 * approvals, commands, and finally a request to the orchestrator. Unknown
 * senders are dropped unread (only `/link <code>` is read). Chat text, quotes
 * and files are data; nothing here ever runs what a message says. What a sender
 * forwards is in `forwarded`, never in `text`, so it is no answer and no command.
 *
 * @param {RouterDeps} deps - Router dependencies
 * @returns {Router} The router
 */
export const createRouter = deps => ({
  /**
   * Handles a platform message.
   *
   * @param {ChannelRuntime} runtime - The channel
   * @param {unknown} raw - What the platform emitted
   * @returns {Promise<(() => Promise<void>) | undefined>} The forward still to
   * run, if any
   */
  handleMessage: (runtime, raw) => handleMessage(deps, runtime, raw),

  /**
   * Handles a platform reaction.
   *
   * @param {ChannelRuntime} runtime - The channel
   * @param {unknown} raw - What the platform emitted
   * @returns {Promise<void>}
   */
  handleReaction: (runtime, raw) => handleReaction(deps, runtime, raw),
});
