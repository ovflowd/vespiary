import { forbidden } from '#core/errors.mjs';
import { PERSON_ACTIONS } from '#services/constants.mjs';
import { effectivePermissions, may } from '#services/permissions.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { PersonAction, WebSession } from '#services/types.d.ts' */
/** @import { Auth, Rights, Role } from '../types.d.ts' */

/** What each action lets a dashboard session do, for refusals. */
const ACTION_TEXT = /** @type {const} */ ({
  ask: 'talk to the orchestrator',
  request: 'post requests',
  queue: 'change the queue',
  approve: 'decide approvals',
});

/**
 * The role a dashboard session acts with: an owner's passkey is an admin, as
 * owners are the only ones who manage people from chat; anyone else's reads
 * what an observer reads, and takes only the actions their person's
 * permissions give (`rightsOf`).
 *
 * @param {readonly string[]} roles - The person's roles
 * @returns {Role} `admin` or `observer`
 */
const sessionRole = roles => (roles.includes('owner') ? 'admin' : 'observer');

/**
 * A dashboard session as a caller.
 *
 * @param {WebSession} session - The session, with its passkey's person
 * @returns {Auth} The caller, as its person's roles make it
 */
export const authOfSession = session => ({
  role: sessionRole(session.personRoles),
  actor: `passkey:${session.userLabel ?? session.credentialId ?? 'unknown'}`,
  via: 'web',
  sessionHash: session.idHash,
  sessionCreatedAt: session.createdAt,
  credentialId: session.credentialId,
  personId: session.personId,
  personName: session.personName,
  personRoles: session.personRoles,
  personPermissions: session.personPermissions,
});

/**
 * What a caller may do: an admin everything; a dashboard session of anyone
 * else the actions and projects its person's roles or own permissions give,
 * as in chat; any other caller only what its role's routes allow.
 *
 * @param {Auth} auth - The caller
 * @returns {Rights} Its rights
 */
export const rightsOf = auth => {
  if (auth.role === 'admin') {
    return { admin: true, actions: [...PERSON_ACTIONS], projects: null };
  }

  if (auth.via !== 'web' || !auth.personRoles) {
    return { admin: false, actions: [], projects: null };
  }

  const granted = effectivePermissions({
    roles: auth.personRoles,
    permissions: auth.personPermissions ?? null,
  });

  return { admin: false, actions: granted.actions, projects: granted.projects };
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
 * Throws unless a dashboard session's person may take an action in a project,
 * as their permissions limit it; anyone else passed the route's guard already.
 *
 * @param {Auth} auth - The caller
 * @param {PersonAction} action - The action
 * @param {{ id: string, name: string }} project - Where
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN` outside the person's projects
 */
export const assertMayIn = (auth, action, project) => {
  if (auth.via !== 'web' || auth.role === 'admin') {
    return;
  }

  const person = {
    roles: auth.personRoles ?? [],
    permissions: auth.personPermissions ?? null,
  };

  if (!may(person, action, { project })) {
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
export const refusal = (auth, action) =>
  auth.via === 'web'
    ? `${auth.personName ?? 'this person'} may not ${ACTION_TEXT[action]}: their roles or permissions do not allow it`
    : `role ${auth.role} cannot do this`;
