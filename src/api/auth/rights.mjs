import { grantsOf, isGrantedEverywhere } from '#access/groups.mjs';
import { confirmationEnd } from '#access/sensitive.mjs';
import { lentBoxes } from '#access/tags.mjs';
import { forbidden } from '#core/errors.mjs';
import { PERSON_ACTIONS } from '#services/constants.mjs';
import { effectivePermissions, may } from '#services/permissions.mjs';
import { actingAs, lendTo } from '#services/person-tokens.mjs';

import { OAUTH_SCOPE_PREFIX } from './oauth/constants.mjs';

/** @import { Principal } from '#access/groups.mjs' */
/** @import { Tag } from '#access/tags.mjs' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { ApiToken } from '#services/models.d.ts' */
/** @import { ApprovalDecision, Permission, Person, Services, TokenIdentity, WebSession } from '#services/types.d.ts' */
/** @import { Auth, Rights, Role } from '../types.d.ts' */

/** What each permission lets a person do, for refusals and prompts. */
export const ACTION_TEXT = /** @type {const} */ ({
  ask: 'talk to the orchestrator',
  request: 'post requests',
  queue: 'change the queue',
  approve: 'decide approvals',
  steer: 'answer jobs',
  operate: 'run machines and queues',
  manage: 'manage projects and people',
  own: 'choose admins and delete projects',
  land: 'approve landings',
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
 * @param {number} [minutes] - The confirmation window now; without it nothing
 * counts as confirmed, as for a stream that only reads
 * @returns {Auth} The caller, as its person's roles make it
 */
export const authOfSession = (session, minutes) => ({
  role: sessionRole(session.personRoles),
  actor: `passkey:${session.userLabel ?? session.credentialId ?? 'unknown'}`,
  via: 'web',
  sessionHash: session.idHash,
  sessionKey: session.key,
  principal: session.personId ?? undefined,
  authenticatedAt: session.createdAt,
  confirmationMinutes: minutes,
  confirmedUntil:
    minutes === undefined ? undefined : confirmationEnd(session, minutes),
  credentialId: session.credentialId,
  confirmedWith: session.confirmedWith,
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
 * @param {Pick<ApiToken, 'id' | 'role' | 'scope'>} token - The token
 * @returns {string} Its scope or its id
 */
export const principalOfToken = ({ id, role, scope }) =>
  scope && (role === 'orchestrator' || scope.startsWith(OAUTH_SCOPE_PREFIX))
    ? scope
    : id;

/**
 * An API token as a caller. A person's acts as them, with what its list leaves
 * of their rights; any other has a role of its own. A narrowed one carries none
 * of them until the switches of what it calls are applied (`taggedAuth`), so a
 * place that forgets to apply them refuses.
 *
 * @param {TokenIdentity} token - The token
 * @returns {Auth} The caller
 */
export const authOfToken = ({ person, permissions = [], access, ...token }) => {
  const held = person && actingAs(person, { permissions, access });
  const narrowed = Boolean(person && access && !permissions.includes('owner'));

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
    ...(narrowed && { boxes: access, holder: person }),
  };
};

/**
 * A narrowed token's caller on a route or tool: with the permissions of the
 * switches that count there, and no others.
 *
 * @param {Auth} auth - The caller
 * @param {Tag} tag - The tag of what it calls
 * @returns {Auth} It there; any other caller as it is
 */
export const taggedAuth = (auth, tag) => {
  if (!auth.holder || !auth.boxes) {
    return auth;
  }

  const lent = lentBoxes(auth.boxes, tag) ?? [];
  const held = lendTo(auth.holder, lent);

  return {
    ...auth,
    tag,
    lent,
    personPermissions: held.permissions,
    personGroups: held.groups,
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
 * Who decides, as the approvals service checks it: an admin as an owner,
 * anybody else as the person they act as, whose permissions may leave out the
 * approval's project.
 *
 * @param {Auth} auth - The caller
 * @returns {Pick<ApprovalDecision, 'roles' | 'permissions'>} The roles, groups
 * and own permissions to decide with
 */
export const deciderOf = auth =>
  auth.role === 'admin'
    ? { roles: ['owner'], permissions: null }
    : {
        ...principalOf(auth),
        roles: [...(auth.personRoles ?? [])],
        // Which switches counted, to lend the same when rights are read again.
        ...(auth.lent && { lent: [...auth.lent] }),
      };

/**
 * The person a caller reads notices as: a token's holds what its list leaves,
 * anyone else's as the directory has them now.
 *
 * @param {Pick<Services, 'people'>} services - The people directory
 * @param {Auth} auth - A caller that acts as a person
 * @returns {Promise<Person>} The person
 */
export const readerOf = async ({ people }, auth) => {
  const person = await people.get(/** @type {string} */ (auth.personId), {
    idOnly: true,
  });

  return isPersonToken(auth)
    ? { ...person, .../** @type {any} */ (principalOf(auth)) }
    : person;
};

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
 * Whether a caller has a permission at all, wherever.
 *
 * @param {Auth} auth - The caller
 * @param {Permission} permission - The permission
 * @returns {boolean} True for an admin, or when one of its groups has it
 */
export const hasAction = (auth, permission) => {
  const { admin, groups } = rightsOf(auth);

  return (
    admin || groups.some(({ permissions }) => permissions.includes(permission))
  );
};

/**
 * Whether the person a caller acts as has a permission for what belongs to no
 * project.
 *
 * @param {Auth} auth - The caller
 * @param {Permission} permission - The permission
 * @returns {boolean} False also for a caller that is no person
 */
export const holdsEverywhere = (auth, permission) =>
  isPerson(auth) && isGrantedEverywhere(principalOf(auth), permission);

/**
 * Throws unless the person a caller acts as may take an action in a project,
 * as their permissions limit it; anyone else passed the route's guard already.
 *
 * @param {Auth} auth - The caller
 * @param {Permission | Permission[]} action - The permission, or several of
 * which one is enough
 * @param {{ id: string, name: string }} project - Where
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN` outside the person's projects
 */
export const assertMayIn = (auth, action, project) => {
  if (!isPerson(auth) || auth.role === 'admin') {
    return;
  }

  const wanted = [action].flat();
  const person = principalOf(auth);

  if (!wanted.some(permission => may(person, permission, { project }))) {
    throw forbidden(
      `${auth.personName ?? 'this person'} may not ${ACTION_TEXT[/** @type {Permission} */ (wanted[0])]} in ${project.name}`
    );
  }
};

/**
 * Why a caller was refused an action, for the 403.
 *
 * @param {Auth} auth - The caller
 * @param {Permission} action - The permission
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
