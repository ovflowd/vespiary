import { conflict, invalid, unavailable } from '#core/errors.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { StatusInfo } from './types.d.ts' */

// The API answers with these, the CLI prints them as they come, and the
// dashboard hides the actions they refuse. Each says what to do first.

/**
 * The CLI command that does a step for a channel.
 *
 * @param {string} command - The `vespiary messaging` subcommand
 * @param {string} id - Channel id
 * @returns {string} The command, in backticks
 */
const cli = (command, id) => `\`vespiary messaging ${command} ${id}\``;

/**
 * A disabled channel: it has no connection to act on.
 *
 * @param {string} id - Channel id
 * @returns {VespiaryError} E_CONFLICT
 */
export const channelDisabled = id =>
  conflict(
    `messaging channel ${id} is disabled: enable it first (${cli('enable', id)})`
  );

/**
 * A channel that cannot reach its platform now: not paired, disconnected,
 * still connecting or failed. Waiting helps the last two, so they are
 * E_UNAVAILABLE; the others need someone to act.
 *
 * @param {string} id - Channel id
 * @param {StatusInfo} info - Its status
 * @returns {VespiaryError} E_CONFLICT, or E_UNAVAILABLE while connecting or
 * in error
 */
export const channelNotConnected = (id, { status, detail }) => {
  const why = detail ? ` (${detail})` : '';

  switch (status) {
    case 'needs_pairing':
      return conflict(
        `messaging channel ${id} is not paired: pair it first (${cli('pair', id)})`
      );
    case 'connecting':
      return unavailable(
        `messaging channel ${id} is still connecting${why}: try again in a moment`
      );
    case 'error':
      return unavailable(
        `messaging channel ${id} is in error${why}: reconnect it once that is fixed (${cli('connect', id)})`
      );
    default:
      return conflict(
        `messaging channel ${id} is disconnected: connect it first (${cli('connect', id)})`
      );
  }
};

/**
 * Pairing a channel that has a phone linked already, connected or not.
 *
 * @param {string} id - Channel id
 * @returns {VespiaryError} E_CONFLICT
 */
export const channelPaired = id =>
  conflict(
    `messaging channel ${id} is already paired: to link another phone, unlink it first (${cli('logout', id)})`
  );

/**
 * Unlinking a channel that has no linked session, such as one that never
 * paired, even while it connects or after an error.
 *
 * @param {string} id - Channel id
 * @returns {VespiaryError} E_CONFLICT
 */
export const channelUnpaired = id =>
  conflict(`messaging channel ${id} is not paired: there is nothing to unlink`);

/**
 * Pairing or unlinking a channel of a platform that connects with a token.
 *
 * @param {string} platform - The platform
 * @returns {VespiaryError} E_INVALID
 */
export const noPairing = platform =>
  invalid(
    `${platform} channels connect with a token: they have no pairing and no session to unlink`
  );

/**
 * A test message from a channel that has no group to send it to.
 *
 * @param {string} id - Channel id
 * @returns {VespiaryError} E_CONFLICT
 */
export const channelWithoutGroup = id =>
  conflict(
    `messaging channel ${id} has no group yet: pick one first (${cli('groups', id)}, then ${cli('use-group', id)} <group>)`
  );
