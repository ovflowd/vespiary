import { boxesShownFor } from '#access/catalogue.mjs';
import { isGranted } from '#access/groups.mjs';
import { OPERATORS } from '#git/queue/constants.mjs';

/** @import { ApiToken, Person } from '#services/types.d.ts' */

/**
 * What a person's token shows as switches, and whether saving them as shown
 * would end its approving of landings.
 *
 * @param {ApiToken} token - A listed token
 * @param {Person | undefined} person - Its person
 * @returns {{ switches?: string[], losesLandings?: true }} Nothing for a token
 * with a role
 */
export const switchesOf = ({ permissions, access }, person) => {
  if (!permissions || !person) {
    return {};
  }

  if (permissions.includes('owner')) {
    return { switches: ['owner'] };
  }

  if (access) {
    return { switches: access };
  }

  const switches = boxesShownFor(person, permissions);
  const lands =
    permissions.includes('approve') &&
    OPERATORS.some(action => permissions.includes(action)) &&
    isGranted(person, 'land');

  return {
    switches,
    ...(lands &&
      !switches.includes('landings:write') && {
        losesLandings: true,
      }),
  };
};

/**
 * The switches an old token of somebody's may be converted to at most, as the
 * conversion will judge it for whoever converts it.
 *
 * @param {ApiToken} token - A listed token
 * @param {Person | undefined} person - Who asks, who alone can convert it
 * @returns {{ convertibleSwitches?: string[] }} Nothing where it may get every
 * switch they hold, or cannot be converted
 */
export const ceilingOf = ({ convertibleTo }, person) =>
  !person || !convertibleTo || convertibleTo.includes('owner')
    ? {}
    : { convertibleSwitches: boxesShownFor(person, convertibleTo) };
