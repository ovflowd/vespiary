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
} from '#messaging/routes/schemas.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, ORCHESTRATOR, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const CHANNELS = `${V1}/messaging/channels`;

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
      'Each with its status, its secret references (never their values) and options.',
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
    body: createBody,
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
      'Queues a notification; the leader delivers it. The answer is the queued entry.',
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
];
