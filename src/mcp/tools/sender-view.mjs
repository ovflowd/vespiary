import {
  describePermissions,
  effectivePermissions,
} from '#services/permissions.mjs';

import { clip } from './result.mjs';

/** @import { Person, PersonPermissions } from '#services/types.d.ts' */

/**
 * What the orchestrator may know about a person, from Vespiary's records and
 * never from what a message says: name, aliases, roles, the description an
 * admin wrote and the permissions in force.
 *
 * @param {Person} person - The person
 * @returns {SenderView} The view
 */
export const senderView = person => {
  const { custom: _custom, ...permissions } = effectivePermissions(person);

  return {
    id: person.id,
    name: person.name,
    aliases: person.aliases,
    roles: person.roles,
    description: person.description,
    permissions,
  };
};

/**
 * A sender view as one line.
 *
 * @param {SenderView} sender - The view
 * @returns {string} Name, aliases, roles, permissions and description
 */
export const senderLine = sender => {
  const aliases = sender.aliases.length
    ? ` (aka ${sender.aliases.join(', ')})`
    : '';
  const about = sender.description
    ? `; about: ${clip(sender.description, 500)}`
    : '';

  return (
    `${sender.name}${aliases}: ${sender.roles.join(', ')}; may ` +
    `${describePermissions(sender.permissions)}${about}`
  );
};

/**
 * @typedef {object} SenderView
 * @property {string} id - Person id
 * @property {string} name - Name
 * @property {string[]} aliases - Other names
 * @property {string[]} roles - Roles
 * @property {string} description - What an admin wrote about them
 * @property {PersonPermissions} permissions - What they may do
 */
