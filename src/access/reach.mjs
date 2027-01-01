import { BOXES, lend } from './catalogue.mjs';
import { approvesForServer, grantsOf } from './groups.mjs';
import { ROUTE_TAGS } from './route-tags.mjs';
import { lentBoxes, PROMPT_TAGS, TOOL_TAGS } from './tags.mjs';

/** @import { Membership } from '#services/types.d.ts' */
/** @import { Principal } from './groups.mjs' */
/** @import { Tag } from './tags.mjs' */

/**
 * @typedef {{ permissions: readonly string[], access?: readonly string[] }}
 * Reaching - What a token is stored with
 */

const EVERY_TAG = [ROUTE_TAGS, TOOL_TAGS, PROMPT_TAGS].flatMap(tags => [
  ...new Set(tags.values()),
]);

/**
 * What a token has on a tagged route or tool. One without switches carries its
 * whole list everywhere.
 *
 * @param {Reaching} token - The token
 * @param {Tag} tag - Where
 * @returns {{ permissions: readonly string[], server: boolean } | null} Null
 * where it is closed
 */
const reachAt = ({ permissions, access }, tag) => {
  if (access) {
    const counted = lentBoxes(access, tag);

    return counted && lend(counted);
  }

  const approves = permissions.includes('approve');

  return {
    permissions: approves ? [...permissions, 'land'] : permissions,
    server: approves,
  };
};

/**
 * @param {Membership} grant - One membership
 * @param {readonly string[]} boxes - The switches that count somewhere
 * @param {{ permissions: readonly string[], server: boolean }} had - What the
 * token had there
 * @returns {boolean} Whether one of them lends what the token had nothing of
 */
const gains = (grant, boxes, had) =>
  boxes.some(id => {
    const box = BOXES.get(id);

    if (box?.server) {
      return !had.server && approvesForServer(grant);
    }

    const lent = (box?.perms ?? []).filter(permission =>
      grant.permissions.includes(permission)
    );

    return (
      lent.length > 0 &&
      !lent.some(permission => had.permissions.includes(permission))
    );
  });

/**
 * Whether a token's new switches let it do anything it could not, which takes a
 * passkey. Judged by what it reaches, route by route and tool by tool, not by
 * the switches it was shown with.
 *
 * @param {Principal} person - Whose token it is, as they are now
 * @param {Reaching} before - The token as it is
 * @param {Reaching} after - It with its new switches
 * @returns {boolean} True when it reaches more
 */
export const widens = (person, before, after) => {
  if (before.permissions.includes('owner')) {
    return false;
  }

  if (after.permissions.includes('owner')) {
    return true;
  }

  const switches = after.access ?? [];

  return EVERY_TAG.some(tag => {
    const counted = lentBoxes(switches, tag);

    if (!counted) {
      return false;
    }

    const had = reachAt(before, tag);

    return !had || grantsOf(person).some(grant => gains(grant, counted, had));
  });
};
