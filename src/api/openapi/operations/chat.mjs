import { acceptance } from '#integrations/terms.mjs';
import {
  WEB_MESSAGES_PER_HOUR,
  WEB_PENDING_UPLOADS,
} from '#messaging/constants.mjs';
import { notifySchema } from '#messaging/model.mjs';
import { identityNamesBody } from '#messaging/routes/identity-names.mjs';
import {
  channelParams,
  createBody,
  groupBody,
  pairBody,
  patchBody,
  qrQuery,
  testBody,
  webConversationBody,
  webMessageBody,
  webMessagesQuery,
  webReadBody,
  webUploadParams,
} from '#messaging/routes/schemas.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, ORCHESTRATOR, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const CHANNELS = `${V1}/messaging/channels`;

const WEB = `${V1}/messaging/web`;

const WEB_LIVE =
  'Runs on the cluster leader, which holds the chat and its files; another node answers 503, and so does the leader while the chat is off (`details.reason` is `off`).';

/**
 * Who may use the dashboard chat: a dashboard session whose person may ask
 * or request, never a token or the socket.
 */
const WEB_CALLER = /** @type {const} */ ({
  roles: ADMIN,
  action: 'ask',
  sessionOnly: true,
});

const LIVE =
  'Runs on the cluster leader, which holds the connections; another node answers 503.';

const CONNECTED =
  'Refused, with what to do first, unless the channel is connected: 409 when it is disabled, not paired or disconnected, 503 while it connects or after an error.';

/**
 * Connecting, disconnecting and logging out share their shape.
 *
 * @param {'connect' | 'disconnect' | 'logout'} action - The action
 * @param {string} summary - What it does
 * @param {string} [refusals] - When it is refused, if it can be
 * @returns {Operation} The operation
 */
const connection = (action, summary, refusals) => ({
  method: 'POST',
  path: `${CHANNELS}/:id/${action}`,
  id: `${action}Channel`,
  tag: 'Chat',
  summary,
  description: refusals ? `${refusals} ${LIVE}` : LIVE,
  roles: ADMIN,
  params: channelParams,
  body: 'none',
});

/** @type {Operation[]} */
export const CHAT_OPERATIONS = [
  {
    method: 'POST',
    path: `${V1}/people/identity-names`,
    id: 'lookUpIdentityNames',
    noToken: true,
    tag: 'People',
    summary: 'Look up the names behind chat identities',
    description:
      "Asks the connected Telegram, Discord and Slack bots what they call one person's identities (`person`) or everyone's, " +
      'those not looked up in the last day, or all of them with `force`. Names also come from the messages people send. ' +
      'A platform without a connected channel is skipped, and so is everything on a node that does not run messaging.',
    roles: ADMIN,
    body: identityNamesBody,
  },
  {
    method: 'GET',
    path: `${V1}/messaging/platforms`,
    id: 'listPlatforms',
    tag: 'Chat',
    summary: 'List the chat platforms',
    description: 'What each platform needs to connect.',
    roles: READ,
  },
  {
    method: 'GET',
    path: CHANNELS,
    id: 'listChannels',
    tag: 'Chat',
    summary: 'List chat channels',
    description:
      'Includes the built-in dashboard chat when it is on. Each channel has its status, secret references (never their values) and options. The built-in channel is managed through messaging.web settings.',
    roles: READ,
  },
  {
    method: 'POST',
    path: CHANNELS,
    id: 'createChannel',
    tag: 'Chat',
    summary: 'Add a chat channel',
    description:
      'Without an `id`, takes the platform name, then `<platform>-2` and so on.',
    roles: ADMIN,
    ownerOnly: true,
    body: createBody.safeExtend(acceptance.shape),
    status: 201,
  },
  {
    method: 'GET',
    path: `${CHANNELS}/:id`,
    id: 'getChannel',
    tag: 'Chat',
    summary: 'Read a chat channel',
    roles: READ,
    params: channelParams,
  },
  {
    method: 'PATCH',
    path: `${CHANNELS}/:id`,
    id: 'updateChannel',
    tag: 'Chat',
    summary: 'Change a chat channel',
    description: 'A secret set to `null` is removed; `options` are merged.',
    roles: ADMIN,
    params: channelParams,
    body: patchBody,
  },
  {
    method: 'DELETE',
    path: `${CHANNELS}/:id`,
    id: 'deleteChannel',
    tag: 'Chat',
    summary: 'Remove a chat channel',
    description: 'And the data its adapter kept, such as a WhatsApp session.',
    roles: ADMIN,
    params: channelParams,
    status: 204,
  },
  {
    method: 'GET',
    path: `${CHANNELS}/:id/status`,
    id: 'getChannelStatus',
    tag: 'Chat',
    summary: "Read a channel's connection status",
    roles: READ,
    params: channelParams,
  },
  {
    method: 'POST',
    path: `${CHANNELS}/:id/group`,
    id: 'setChannelGroup',
    tag: 'Chat',
    summary: 'Point a channel at a group',
    roles: ADMIN,
    params: channelParams,
    body: groupBody,
  },
  {
    method: 'POST',
    path: `${CHANNELS}/:id/test`,
    id: 'testChannel',
    tag: 'Chat',
    summary: "Send a test message to a channel's group",
    description: `${CONNECTED} A channel without a group is refused with 409 too. ${LIVE}`,
    roles: ADMIN,
    params: channelParams,
    body: testBody,
  },
  {
    method: 'POST',
    path: `${CHANNELS}/:id/pair`,
    id: 'pairChannel',
    tag: 'Chat',
    summary: 'Open a pairing window',
    description: `A QR code, or with \`phone\` a code for that number (WhatsApp). Refused with 400 for a platform that connects with a token, and with 409 for a channel that is disabled, disconnected, or paired already (unlink it first). ${LIVE}`,
    roles: ADMIN,
    params: channelParams,
    body: pairBody,
  },
  {
    method: 'GET',
    path: `${CHANNELS}/:id/qr`,
    id: 'getChannelQr',
    tag: 'Chat',
    summary: 'Read the current pairing QR code',
    description: `\`format=svg\` returns the live WhatsApp QR in the \`svg\` field. Never cached. ${LIVE}`,
    roles: ADMIN,
    params: channelParams,
    query: qrQuery,
  },
  {
    method: 'GET',
    path: `${CHANNELS}/:id/groups`,
    id: 'listChannelGroups',
    tag: 'Chat',
    summary: 'List the groups the bot can post in',
    description: `${CONNECTED} ${LIVE}`,
    roles: ADMIN,
    params: channelParams,
  },
  {
    method: 'GET',
    path: `${CHANNELS}/:id/members`,
    id: 'listChannelMembers',
    tag: 'Chat',
    summary: "List the members of a channel's group",
    description: `${CONNECTED} ${LIVE}`,
    roles: ADMIN,
    params: channelParams,
  },
  connection('connect', 'Connect a channel'),
  connection('disconnect', 'Disconnect a channel'),
  connection(
    'logout',
    'Log a channel out',
    'Forgets the linked WhatsApp session. Refused with 400 for a platform that connects with a token, and with 409 for a channel that is disabled, disconnected or has no phone linked.'
  ),
  {
    method: 'POST',
    path: `${V1}/messaging/notify`,
    id: 'notify',
    tag: 'Chat',
    summary: 'Send a message',
    description:
      'Queues a notification; the leader delivers it. The answer is the queued entry. For the orchestrator, `note` in it says who gets the message in the daily digest instead of at once.',
    roles: ORCHESTRATOR,
    body: notifySchema,
    status: 202,
  },
  {
    method: 'GET',
    path: `${V1}/messaging/brief`,
    id: 'previewBrief',
    tag: 'Chat',
    summary: 'Preview the daily brief',
    description: 'As it would be sent now.',
    roles: READ,
    projects: 'whole',
  },
  {
    method: 'POST',
    path: `${V1}/messaging/brief`,
    id: 'sendBrief',
    tag: 'Chat',
    summary: 'Send the daily brief now',
    roles: ADMIN,
    body: 'none',
    status: 202,
  },
  {
    method: 'POST',
    path: `${WEB}/conversations`,
    id: 'changeWebChatConversation',
    tag: 'Chat',
    summary: 'Create, rename, clear or delete your dashboard conversation',
    description: `Returns the conversation id to open. A conversation made without a title is named after its first message, and an unused one is returned instead of making another. A person can keep 100 (409 beyond). Clearing keeps the title. Neither clearing nor deleting cancels requests. ${WEB_LIVE}`,
    ...WEB_CALLER,
    body: webConversationBody,
  },
  {
    method: 'GET',
    path: `${WEB}/messages`,
    id: 'listWebChatMessages',
    tag: 'Chat',
    summary: 'Read your dashboard chat',
    description: `Returns your conversations and unread counts with the selected conversation (the oldest by default). Only conversation messages and request-linked progress appear here. Alerts and reminders are in the notification center. Returns the newest messages, those before \`before\`, or those after \`after\`, oldest first, with the last one read and how many answers came since. A message has \`receivedAt\` once the orchestrator got it. \`waiting\` is the answer still owed, or null: its \`requestId\`, when it was sent as \`since\`, whether it was \`delivered\` to the orchestrator, and after a minute the \`cause\` of the delay (\`stopped\`, \`login\`, \`setup\`, \`failed\`, \`prompt\`, \`limit\`, \`stale\`, \`busy\` or \`owner\`). ${WEB_LIVE}`,
    ...WEB_CALLER,
    query: webMessagesQuery,
  },
  {
    method: 'POST',
    path: `${WEB}/messages`,
    id: 'sendWebChatMessage',
    tag: 'Chat',
    summary: 'Write to the orchestrator from the dashboard',
    description: `Goes the way a private chat message does: commands answer at once, anything else becomes a request. \`uploads\` are ids from the upload route; only owners, approvers and people whose group may approve may send files. 429 past ${WEB_MESSAGES_PER_HOUR} messages an hour. ${WEB_LIVE}`,
    ...WEB_CALLER,
    body: webMessageBody,
    status: 201,
  },
  {
    method: 'POST',
    path: `${WEB}/read`,
    id: 'markWebChatRead',
    tag: 'Chat',
    summary: 'Mark your dashboard chat read',
    description: `Up to \`messageId\`; it never moves back. ${WEB_LIVE}`,
    ...WEB_CALLER,
    body: webReadBody,
  },
  {
    method: 'GET',
    path: `${WEB}/commands`,
    id: 'listWebChatCommands',
    tag: 'Chat',
    summary: 'List the chat commands you may run',
    description: "As `/help` lists them, for the composer's suggestions.",
    ...WEB_CALLER,
  },
  {
    method: 'PUT',
    path: `${WEB}/uploads`,
    id: 'uploadWebChatFile',
    tag: 'Chat',
    summary: 'Attach a file to your next message',
    description: `The \`application/octet-stream\` body, with its \`Content-Length\`, up to \`messaging.attachments.maxBytes\`. Its type is detected from the content and must be one of \`messaging.attachments.types\`. Only for owners, approvers and people whose group may approve, checked before the body is read; 409 while you have ${WEB_PENDING_UPLOADS} files waiting. An upload no message takes within the hour is deleted. ${WEB_LIVE}`,
    ...WEB_CALLER,
    headers: [
      {
        name: 'X-File-Name',
        description: 'The file name, percent-encoded.',
      },
    ],
    body: 'binary',
    status: 201,
  },
  {
    method: 'GET',
    path: `${WEB}/uploads/:id`,
    id: 'getWebChatFile',
    tag: 'Chat',
    summary: 'Download a file of your dashboard chat',
    description: `Yours only; another person's answers 404. PNG, JPEG, GIF and WebP images come inline, anything else as a download, never sniffed. ${WEB_LIVE}`,
    ...WEB_CALLER,
    params: webUploadParams,
    produces: 'binary',
  },
  {
    method: 'DELETE',
    path: `${WEB}/uploads/:id`,
    id: 'deleteWebChatFile',
    tag: 'Chat',
    summary: 'Take a file off before sending it',
    description: `Deletes one of your uploads that no message took; a sent one answers 404. ${WEB_LIVE}`,
    ...WEB_CALLER,
    params: webUploadParams,
    status: 204,
  },
];
