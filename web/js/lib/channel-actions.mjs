import { PLATFORMS } from './constants.mjs';

/** @import { ChannelActions, ChannelButton } from '../types.d.ts' */

// What a chat channel's card offers comes from the state the API reports. The
// API refuses the same actions in the same states
// (`src/messaging/channel-refusals.mjs`), so a button the card shows works,
// and one it hides would be refused.

/** @type {ChannelButton} */
const DISCONNECT = { action: 'disconnect', label: 'Disconnect' };
/** @type {ChannelButton} */
const UNLINK = { action: 'unlink', label: 'Unlink' };
/** @type {ChannelButton} */
const RECONNECT = { action: 'connect', label: 'Reconnect' };
/** @type {ChannelButton} */
const PAIR = { action: 'pair', label: 'Pair' };

/**
 * Whether a channel links by pairing a phone (WhatsApp) instead of a token.
 *
 * @param {string} platform - The platform
 * @returns {boolean} True for WhatsApp
 */
const pairs = platform =>
  PLATFORMS.find(item => item.id === platform)?.pairs ?? false;

/**
 * A connected channel picks its group first, then tests it.
 *
 * @param {any} channel - The channel
 * @param {ChannelButton[]} leave - Disconnect, and unlink when it pairs
 * @returns {ChannelActions} Its actions
 */
const connectedActions = (channel, leave) => {
  if (!channel.group) {
    return {
      next: { action: 'groups', label: 'Pick group' },
      hint: 'Pick the group for progress, commands and approvals.',
      more: leave,
    };
  }

  return {
    next: null,
    hint: null,
    more: [
      { action: 'test', label: 'Test message' },
      { action: 'groups', label: 'Change group' },
      ...leave,
    ],
  };
};

/**
 * An unpaired WhatsApp channel pairs, again after a logout. While a pairing
 * window is open, the status detail says how far it got (a QR code to scan,
 * a code to type), so no hint covers it.
 *
 * @param {any} channel - The channel
 * @returns {ChannelActions} Its actions
 */
const pairingActions = channel => {
  switch (channel.reason) {
    case 'pairing':
      return { next: PAIR, hint: null, more: [] };
    case 'logged_out':
      return {
        next: { action: 'pair', label: 'Re-pair' },
        hint: 'Vespiary was logged out of WhatsApp. Scan a new QR code to link the phone again.',
        more: [],
      };
    default:
      return {
        next: PAIR,
        hint: "Scan a QR code with the phone that should be Vespiary's number.",
        more: [],
      };
  }
};

/**
 * A channel in error reconnects, unless the platform refused its token or one
 * is missing: only a new one helps then, so editing comes first. A WhatsApp
 * channel can unlink the phone it has linked.
 *
 * @param {any} channel - The channel
 * @param {boolean} pairable - Whether its platform pairs a phone
 * @returns {ChannelActions} Its actions
 */
const errorActions = (channel, pairable) => {
  if (channel.reason === 'credentials') {
    return {
      next: { action: 'edit', label: 'Edit token' },
      hint: null,
      more: [RECONNECT],
    };
  }

  return {
    next: RECONNECT,
    hint: null,
    more: pairable && channel.linked !== false ? [UNLINK] : [],
  };
};

/**
 * The actions of a channel in its current state, per platform: WhatsApp pairs
 * and unlinks, token platforms never do; groups and test messages need a
 * connection, a test message a group too.
 *
 * @param {any} channel - A channel as GET /messaging/channels lists it
 * @returns {ChannelActions} The next step, its hint and the other actions
 */
export const channelActions = channel => {
  const pairable = pairs(channel.platform);

  if (!channel.enabled) {
    return {
      next: { action: 'enable', label: 'Enable' },
      hint: null,
      more: [],
    };
  }

  switch (channel.status) {
    case 'connected':
      return connectedActions(
        channel,
        pairable ? [DISCONNECT, UNLINK] : [DISCONNECT]
      );
    case 'needs_pairing':
      return pairable
        ? pairingActions(channel)
        : { next: null, hint: null, more: [] };
    case 'connecting':
      // A pairing window opens a new socket for each QR code, so the channel
      // connects again in between: it still pairs, and its card stays put.
      return pairable && channel.reason === 'pairing'
        ? pairingActions(channel)
        : { next: null, hint: null, more: [DISCONNECT] };
    case 'error':
      return errorActions(channel, pairable);
    default:
      return {
        next: { action: 'connect', label: 'Connect' },
        hint: null,
        more: [],
      };
  }
};
