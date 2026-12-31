import { z } from 'zod';

import { grantsOf, isGranted } from '#access/groups.mjs';

import { CHAT_KINDS, PERMISSIONS, PERSON_ACTIONS } from './constants.mjs';

/** @import { Principal } from '#access/groups.mjs' */
/** @import { Permission, PersonAction, PersonPermissions, PermissionScope } from './types.d.ts' */

const scopeName = z.string().trim().min(1).max(100);

/**
 * The chats a person is limited to and, with `actions`, permissions of their
 * own that replace what their roles or groups give. `null` scopes mean
 * everywhere.
 */
export const permissionsSchema = z
  .strictObject({
    actions: z
      .array(z.enum(PERSON_ACTIONS))
      .max(PERSON_ACTIONS.length)
      .optional(),
    projects: z.array(scopeName).max(64).nullable().default(null),
    chats: z
      .array(z.enum(CHAT_KINDS))
      .min(1)
      .max(CHAT_KINDS.length)
      .default([...CHAT_KINDS]),
    channels: z.array(scopeName).max(32).nullable().default(null),
  })
  .refine(({ actions, projects }) => actions || projects === null, {
    path: ['projects'],
    message: 'projects need actions: name them in groups instead',
  });

/**
 * What a person may do of the person actions, their groups added up. `actions` and `projects` are
 * all of them, which does not mean every action in every project: ask `may`
 * for that. An owner always everything, anywhere, so nobody locks themselves
 * out.
 *
 * @param {Principal} person - The person
 * @returns {PersonPermissions & { custom: boolean }} The permissions in force,
 * and whether they are the person's own, from before groups
 */
export const effectivePermissions = person => {
  const groups = grantsOf(person);
  const limits = person.roles.includes('owner') ? null : person.permissions;

  return {
    actions: PERSON_ACTIONS.filter(action =>
      groups.some(({ permissions }) => permissions.includes(action))
    ),
    projects: groups.some(({ projects }) => projects === null)
      ? null
      : groups.flatMap(({ projects }) => projects ?? []),
    chats: CHAT_KINDS.filter(kind => limits?.chats.includes(kind) ?? true),
    channels: limits?.channels ?? null,
    custom: Boolean(limits) && groups.some(({ group }) => group === null),
  };
};

/**
 * Every permission somebody has somewhere, those only built-in groups hold
 * included.
 *
 * @param {Principal} person - The person
 * @returns {Permission[]} The permissions
 */
export const heldPermissions = person =>
  PERMISSIONS.filter(permission => isGranted(person, permission));

/**
 * Tells whether a person may take an action in a scope. Each scope key is
 * checked only when given; a `project` of `null` is something that belongs to
 * no project, which only a person allowed every project may touch.
 *
 * @param {Principal} person - The person
 * @param {Permission} action - What they want to do
 * @param {PermissionScope} [scope] - Where
 * @returns {boolean} True when allowed
 */
export const may = (person, action, scope = {}) => {
  const { chats, channels } = effectivePermissions(person);

  return (
    isGranted(person, action, scope.project) &&
    (!scope.chatKind || chats.includes(scope.chatKind)) &&
    (!scope.channelId ||
      channels === null ||
      channels.includes(scope.channelId))
  );
};

/**
 * Tells whether Vespiary listens to a person in a chat at all: never to
 * somebody in no group.
 *
 * @param {Principal} person - The person
 * @param {{ chatKind: 'dm' | 'group', channelId: string }} where - The chat
 * @returns {boolean} True when the chat is in their scope
 */
export const listensTo = (person, where) => {
  const { chats, channels } = effectivePermissions(person);

  return (
    grantsOf(person).length > 0 &&
    chats.includes(where.chatKind) &&
    (channels === null || channels.includes(where.channelId))
  );
};

/**
 * Actions and where they count, in words.
 *
 * @param {readonly Permission[]} actions - The actions
 * @param {string[] | null} projects - The projects, or null for all
 * @returns {string} Such as "ask, request; projects web, api"
 */
const describeActions = (actions, projects) =>
  `${actions.join(', ') || 'nothing'}; ${
    projects ? `projects ${projects.join(', ') || 'none'}` : 'every project'
  }`;

/**
 * The chats somebody is limited to, in words.
 *
 * @param {Pick<PersonPermissions, 'chats' | 'channels'>} granted - The limits
 * @returns {string} Such as "DMs only; channels wa"
 */
const describeChats = ({ chats, channels }) => {
  const kinds =
    chats.length === CHAT_KINDS.length
      ? 'DMs and groups'
      : `${chats[0] === 'dm' ? 'DMs' : 'groups'} only`;

  return channels
    ? `${kinds}; channels ${channels.join(', ') || 'none'}`
    : kinds;
};

/**
 * One line describing permissions, for chat, the CLI and the orchestrator.
 *
 * @param {PersonPermissions} granted - The permissions
 * @returns {string} Such as "ask, request; projects web, api; dm only"
 */
export const describePermissions = granted =>
  `${describeActions(granted.actions, granted.projects)}; ${describeChats(granted)}`;

/**
 * What a person may do in one line, group by group when the groups are for
 * some projects: added up, it would claim every action everywhere.
 *
 * @param {Principal} person - The person
 * @returns {string} Such as "ask; every project + approve; projects web; DMs
 * and groups"
 */
export const describeRights = person => {
  const granted = effectivePermissions(person);
  const groups = grantsOf(person);

  if (groups.length === 0) {
    return 'nothing (in no group)';
  }

  if (groups.every(({ projects }) => projects === null)) {
    return `${describeActions(heldPermissions(person), null)}; ${describeChats(granted)}`;
  }

  const parts = groups.map(({ permissions, projects, projectNames }) =>
    describeActions(permissions, projectNames ?? projects)
  );

  return `${parts.join(' + ')}; ${describeChats(granted)}`;
};
