import { grantsOf } from '#access/groups.mjs';
import { forbidden } from '#core/errors.mjs';
import { PERSON_ACTIONS } from '#services/constants.mjs';
import { effectivePermissions, may } from '#services/permissions.mjs';
import { limitTo } from '#services/person-tokens.mjs';

import { OAUTH_SCOPE_PREFIX } from './oauth/constants.mjs';

/** @import { Principal } from '#access/groups.mjs' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { PersonAction, TokenIdentity, WebSession } from '#services/types.d.ts' */
/** @import { Auth, Rights, Role } from '../types.d.ts' */

/** What each action lets a person do, for refusals and prompts. */
export const ACTION_TEXT = /** @type {const} */ ({
  ask: 'talk to the orchestrator',
  request: 'post requests',
  queue: 'change the queue',
  approve: 'decide approvals',
});

/**
 * The role a person acts with: an owner is an admin, as owners are the only
 * ones who manage people from chat; anyone else reads what an observer reads,
 * and takes only the actions their permissions give (`rightsOf`).
 *
 * @param {readonly string[]} roles - The person's roles
 * @returns {Role} `admin` or `observer`
 */
const sessionRole = roles => (roles.includes('owner') ? 'admin' : 'observer');

/**
 * A dashboard session as a caller.
 *
 * @param {WebSession & { key?: string }} session - The session, with its
 * passkey's person, and its key when it was read from its cookie
 * @returns {Auth} The caller, as its person's roles make it
 */
export const authOfSession = session => ({
  role: sessionRole(session.personRoles),
  actor: `passkey:${session.userLabel ?? session.credentialId ?? 'unknown'}`,
  via: 'web',
  sessionHash: session.idHash,
  sessionKey: session.key,
  principal: session.personId ?? undefined,
  authenticatedAt: session.createdAt,
  credentialId: session.credentialId,
  personId: session.personId,
  personName: session.personName,
  personRoles: session.personRoles,
  personPermissions: session.personPermissions,
  personGroups: session.personGroups,
});

/**
 * What a token asks as. Two kinds are replaced again and again, and go on under
 * their scope: a client that signed in gets another token every hour, the
 * orchestrator each time Vespiary starts.
 *
 * @param {Pick<TokenIdentity, 'id' | 'role' | 'scope'>} token - The token
 * @returns {string} Its scope or its id
 */
const principalOfToken = ({ id, role, scope }) =>
  scope && (role === 'orchestrator' || scope.startsWith(OAUTH_SCOPE_PREFIX))
    ? scope
    : id;

/**
 * An API token as a caller. A person's acts as them, with what its list leaves
 * of their rights; any other has a role of its own.
 *
 * @param {TokenIdentity} token - The token
 * @returns {Auth} The caller
 */
export const authOfToken = ({ person, permissions = [], ...token }) => {
  const held = person && limitTo(person, permissions);

  return {
    role: held ? sessionRole(held.roles) : token.role,
    actor: `token:${token.label}`,
    via: 'token',
    tokenId: token.id,
    principal: principalOfToken(token),
    ownerId: token.ownerId,
    scope: token.scope,
    ...(held && {
      personId: held.id,
      personName: held.name,
      personRoles: held.roles,
      personPermissions: held.permissions,
      personGroups: held.groups,
    }),
  };
};

/**
 * The keys `EventBus.revoke` ends a caller's access with, for a stream or
 * socket that must close at once.
 *
 * @param {Auth} auth - The caller
 * @returns {Set<string>} The keys, none for the unix socket
 */
export const revocationKeys = auth => {
  if (auth.via === 'web') {
    return new Set([
      'sessions',
      `session:${auth.sessionHash}`,
      `credential:${auth.credentialId}`,
      `person:${auth.personId}`,
    ]);
  }

  return new Set([
    ...(auth.tokenId ? [`token:${auth.tokenId}`] : []),
    ...(auth.scope ? [`scope:${auth.scope}`] : []),
    ...(auth.personId ? [`person:${auth.personId}`] : []),
  ]);
};

/**
 * Whether a caller acts as a person, whose groups and projects limit it: a
 * dashboard session, or a token of theirs. Ask `via` only for what needs a
 * browser or a passkey.
 *
 * @param {Auth} auth - The caller
 * @returns {boolean} False for the CLI on the server and for tokens with a
 * role of their own
 */
export const isPerson = auth => auth.personRoles !== undefined;

/**
 * Whether a caller is a program that acts as a person, with a token of theirs.
 *
 * @param {Auth} auth - The caller
 * @returns {boolean} False for a person in a session too
 */
export const isPersonToken = auth => auth.via === 'token' && isPerson(auth);

/**
 * Who asks for something, as an approval keeps it: a person in a session, and
 * otherwise the token itself. A person may answer what their token asked for,
 * but no program may answer itself.
 *
 * @param {Auth} auth - The caller
 * @returns {string} The person, the token, the MCP client or the actor label
 */
export const askerOf = auth => auth.principal ?? auth.actor;

/**
 * The person a caller acts as, as the access checks take them.
 *
 * @param {Auth} auth - The caller
 * @returns {Principal} The person; for anyone else, somebody who may nothing
 */
export const principalOf = auth => ({
  roles: auth.personRoles ?? [],
  permissions: auth.personPermissions ?? null,
  groups: auth.personGroups,
});

/**
 * Whether a caller is a person in no group, who may not even read.
 *
 * @param {Auth} auth - The caller
 * @returns {boolean} True when they are
 */
export const isInNoGroup = auth => auth.personGroups?.length === 0;

/**
 * What a caller may do: an admin everything; whoever acts as a person the
 * actions and projects their groups give, as in chat; any other caller only
 * what its role's routes allow.
 *
 * @param {Auth} auth - The caller
 * @returns {Rights} Its rights
 */
export const rightsOf = auth => {
  if (auth.role === 'admin') {
    return {
      admin: true,
      actions: [...PERSON_ACTIONS],
      projects: null,
      groups: auth.personGroups ?? [],
    };
  }

  if (!isPerson(auth)) {
    return { admin: false, actions: [], projects: null, groups: [] };
  }

  const person = principalOf(auth);
  const { actions, projects } = effectivePermissions(person);

  return { admin: false, actions, projects, groups: [...grantsOf(person)] };
};

/**
 * Whether a caller may take a person action at all, wherever.
 *
 * @param {Auth} auth - The caller
 * @param {PersonAction} action - The action
 * @returns {boolean} True when its rights include it
 */
export const hasAction = (auth, action) =>
  rightsOf(auth).actions.includes(action);

/**
 * Throws unless the person a caller acts as may take an action in a project,
 * as their permissions limit it; anyone else passed the route's guard already.
 *
 * @param {Auth} auth - The caller
 * @param {PersonAction} action - The action
 * @param {{ id: string, name: string }} project - Where
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN` outside the person's projects
 */
export const assertMayIn = (auth, action, project) => {
  if (!isPerson(auth) || auth.role === 'admin') {
    return;
  }

  if (!may(principalOf(auth), action, { project })) {
    throw forbidden(
      `${auth.personName ?? 'this person'} may not ${ACTION_TEXT[action]} in ${project.name}`
    );
  }
};

/**
 * Why a caller was refused an action, for the 403.
 *
 * @param {Auth} auth - The caller
 * @param {PersonAction} action - The action
 * @returns {string} The message
 */
export const refusal = (auth, action) => {
  if (!isPerson(auth)) {
    return `role ${auth.role} cannot do this`;
  }

  const name = auth.personName ?? 'this person';

  return auth.via === 'web'
    ? `${name} may not ${ACTION_TEXT[action]}: their roles or permissions do not allow it`
    : `this token may not ${ACTION_TEXT[action]}: its list, or what ${name} may do, does not allow it`;
};
