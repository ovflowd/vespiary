import { z } from 'zod';

import { CHAT_KINDS, PERSON_ACTIONS } from './constants.mjs';

/**
 * @import {
 *   PersonAction,
 *   PersonPermissions,
 *   PersonRole,
 *   PermissionScope,
 * } from './types.d.ts'
 */

/**
 * What each role may do when a person has no permissions of their own. An
 * observer only talks; a member may also ask for work.
 *
 * @type {Record<PersonRole, readonly PersonAction[]>}
 */
const ROLE_ACTIONS = {
  owner: PERSON_ACTIONS,
  approver: PERSON_ACTIONS,
  member: ['ask', 'request'],
  observer: ['ask'],
};

const scopeName = z.string().trim().min(1).max(100);

/**
 * A person's own permissions, replacing what their roles give. `null` scopes
 * mean everywhere.
 */
export const permissionsSchema = z.strictObject({
  actions: z.array(z.enum(PERSON_ACTIONS)).max(PERSON_ACTIONS.length),
  projects: z.array(scopeName).max(64).nullable().default(null),
  chats: z
    .array(z.enum(CHAT_KINDS))
    .min(1)
    .max(CHAT_KINDS.length)
    .default([...CHAT_KINDS]),
  channels: z.array(scopeName).max(32).nullable().default(null),
});

/**
 * What a person may do: an owner always everything, anywhere, so nobody locks
 * themselves out; anyone else their own permissions when set, else what their
 * roles give.
 *
 * @param {{ roles: readonly string[], permissions?: PersonPermissions | null }}
 * person - Roles and own permissions
 * @returns {PersonPermissions & { custom: boolean }} The permissions in force,
 * and whether they are the person's own
 */
export const effectivePermissions = person => {
  const owner = person.roles.includes('owner');

  if (person.permissions && !owner) {
    return {
      actions: PERSON_ACTIONS.filter(action =>
        person.permissions?.actions.includes(action)
      ),
      projects: person.permissions.projects,
      chats: CHAT_KINDS.filter(kind =>
        person.permissions?.chats.includes(kind)
      ),
      channels: person.permissions.channels,
      custom: true,
    };
  }

  const granted = new Set(
    person.roles.flatMap(
      role => ROLE_ACTIONS[/** @type {PersonRole} */ (role)] ?? []
    )
  );

  return {
    actions: PERSON_ACTIONS.filter(action => granted.has(action)),
    projects: null,
    chats: [...CHAT_KINDS],
    channels: null,
    custom: false,
  };
};

/**
 * Tells whether a scope list allows a value; `null` allows everything.
 *
 * @param {string[] | null} allowed - The list, or null for all
 * @param {string[]} names - The value's names (id and name)
 * @returns {boolean} True when allowed
 */
const inList = (allowed, names) =>
  allowed === null || names.some(name => allowed.includes(name));

/**
 * Tells whether a person may take an action in a scope. Each scope key is
 * checked only when given; a `project` of `null` is something that belongs to
 * no project, which only a person allowed every project may touch.
 *
 * @param {{ roles: readonly string[], permissions?: PersonPermissions | null }}
 * person - Roles and own permissions
 * @param {PersonAction} action - What they want to do
 * @param {PermissionScope} [scope] - Where
 * @returns {boolean} True when allowed
 */
export const may = (person, action, scope = {}) => {
  const granted = effectivePermissions(person);

  if (!granted.actions.includes(action)) {
    return false;
  }

  if (scope.chatKind && !granted.chats.includes(scope.chatKind)) {
    return false;
  }

  if (scope.channelId && !inList(granted.channels, [scope.channelId])) {
    return false;
  }

  if (scope.project === null) {
    return granted.projects === null;
  }

  if (scope.project) {
    return inList(granted.projects, [scope.project.id, scope.project.name]);
  }

  return true;
};

/**
 * Tells whether Vespiary listens to a person in a chat at all.
 *
 * @param {{ roles: readonly string[], permissions?: PersonPermissions | null }}
 * person - Roles and own permissions
 * @param {{ chatKind: 'dm' | 'group', channelId: string }} where - The chat
 * @returns {boolean} True when the chat is in their scope
 */
export const listensTo = (person, where) => {
  const granted = effectivePermissions(person);

  return (
    granted.chats.includes(where.chatKind) &&
    inList(granted.channels, [where.channelId])
  );
};

/**
 * One line describing permissions, for chat, the CLI and the orchestrator.
 *
 * @param {PersonPermissions} granted - The permissions
 * @returns {string} Such as "ask, request; projects web, api; dm only"
 */
export const describePermissions = granted => {
  const actions = granted.actions.join(', ') || 'nothing';
  const projects = granted.projects
    ? `projects ${granted.projects.join(', ') || 'none'}`
    : 'every project';
  const chats =
    granted.chats.length === CHAT_KINDS.length
      ? 'DMs and groups'
      : `${granted.chats[0] === 'dm' ? 'DMs' : 'groups'} only`;
  const channels = granted.channels
    ? `; channels ${granted.channels.join(', ') || 'none'}`
    : '';

  return `${actions}; ${projects}; ${chats}${channels}`;
};
