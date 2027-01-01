import { z } from 'zod';

import { assertConfirmed } from '#access/sensitive.mjs';
import { PLATFORMS } from '#config/constants.mjs';
import { forbidden } from '#core/errors.mjs';
import { removeCliLogins } from '#git/cli-login.mjs';
import { removeLinkOf } from '#git/routes-links.mjs';
import { removeOwnAccount } from '#git/routes-personal.mjs';
import { assertMayGrant } from '#services/members.mjs';
import { SERVER } from '#services/private-chats.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import {
  assertChatAccountChange,
  assertMayRemoveChats,
  assertOwnOrOwner,
  ownLinkCode,
} from '../auth/chat-accounts.mjs';
import {
  requireAdmin,
  requireEverywhere,
  requireInPerson,
  requireServer,
  requireWholeRead,
} from '../auth/guard.mjs';
import { gitRemoved } from '../auth/passkeys.mjs';
import { isPerson, principalOf } from '../auth/rights.mjs';
import { MAX_LINK_CODE_TTL_SEC } from '../constants.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { addAction, personAction } from '../sensitive-words.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { GitLink } from '#services/git-links.mjs' */
/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { Person } from '#services/models.d.ts' */
/** @import { NewcomerCheck, PersonCheck, RemovalCheck } from '#services/people.mjs' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */

export const identityBody = z.strictObject({
  platform: z.enum(PLATFORMS),
  id: z.string().trim().min(1).max(200),
});

export const identityParams = z.strictObject({
  id: z.string().min(1),
  platform: z.enum(PLATFORMS),
  platformId: z.string().min(1).max(200),
});

export const gitParams = idParams.extend({
  item: z.string().min(1).max(100),
});

export const linkCodeBody = z.strictObject({
  ttlSec: z.number().int().min(60).max(MAX_LINK_CODE_TTL_SEC).optional(),
});

/**
 * A code whose first sender is linked to a person.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction>} The action
 */
const makesLinkCode = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  assertOwnOrOwner(authOf(request), id);
  const person = await ctx.services.people.get(id);

  return {
    line: 'waysIn',
    sentence: `Make a code that connects a chat account to ${person.name}`,
  };
};

/**
 * A person as a caller may see them. Chat identities are phone numbers and
 * account ids, so, as over MCP, only an admin sees them and the names behind
 * them; anyone else sees which platforms reach the person.
 *
 * @param {Auth} auth - The caller
 * @param {Person} person - The person
 * @returns {unknown} The person, or the person without `identities`,
 * `identityNames` and `provenIdentities`
 */
const personView = (auth, person) => {
  if (auth.role === 'admin') {
    return person;
  }

  const {
    identities,
    identityNames: _names,
    provenIdentities: _proven,
    ...rest
  } = person;

  return { ...rest, platforms: Object.keys(identities) };
};

/**
 * @param {GitLink[]} [links] - A person's linked accounts
 * @returns {{ id: string, host: string, login: string }[]} What an owner sees
 * of them
 */
const linksView = (links = []) =>
  links.map(({ id, host, login }) => ({ id, host, login }));

/**
 * Everyone Vespiary knows, with roles and, for an admin, chat identities and
 * linked Git accounts.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ people: unknown[] }>} The people
 */
const listPeople = async (ctx, request) => {
  const auth = authOf(request);
  const people = await ctx.services.people.list();

  if (auth.role !== 'admin') {
    return { people: people.map(person => personView(auth, person)) };
  }

  const links = await ctx.services.git.gitLinksByPerson();

  return {
    people: people.map(person => ({
      ...person,
      links: linksView(links.get(person.id)),
    })),
  };
};

/**
 * A person by id or name. An owner also sees where the person connected Git
 * accounts of their own or linked one, and as whom, to remove one.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The person
 */
const getPerson = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  const person = await ctx.services.people.get(id);

  if (auth.role !== 'admin') {
    return personView(auth, person);
  }

  const accounts = await ctx.services.git.of(person.id).listAccounts();
  const links = await ctx.services.git.of(person.id).gitLinks();

  return {
    ...person,
    git: accounts.map(account => ({
      id: account.id,
      host: account.host,
      login: account.lastCheck?.login ?? null,
    })),
    links: linksView(links),
  };
};

/**
 * Removes a Git account a person connected. Nobody else can change it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const removeGit = async (ctx, request, reply) => {
  const { id, item } = validate(gitParams, request.params, 'params');
  const person = await ctx.services.people.get(id, { idOnly: true });
  await removeOwnAccount(ctx, request, { personId: person.id, id: item });
  reply.status(204);
};

/**
 * Removes an account a person linked. Only they can link it again.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const removeGitLinkOf = async (ctx, request, reply) => {
  const { id, item } = validate(gitParams, request.params, 'params');
  const person = await ctx.services.people.get(id, { idOnly: true });
  await removeLinkOf(ctx, request, { personId: person.id, id: item });
  reply.status(204);
};

/** What somebody who is no owner may say of a person they add. */
const NEWCOMER_FIELDS = new Set(['name', 'aliases', 'description', 'groups']);

/**
 * What a caller who is no owner may not give or take of a person's groups.
 *
 * @param {Auth} auth - The caller
 * @param {{ before: Person | null, after: Person | null }} change - The person
 * before and after
 * @param {{ id: string, name: string }[]} projects - Every project
 * @returns {void}
 */
const assertGrants = (auth, change, projects) => {
  if (auth.role !== 'admin') {
    assertMayGrant(principalOf(auth), change, projects);
  }
};

/**
 * The check inside adding a person, which always gives somebody rights. It
 * names the groups and projects as the service found them.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {{ id: string, name: string }[]} projects - Every project
 * @returns {NewcomerCheck} The check
 */
const confirmedAdd = (ctx, auth, projects) => async (person, fields) => {
  assertChatAccountChange(auth, {}, person.identities);
  assertGrants(auth, { before: null, after: person }, projects);
  await assertConfirmed(ctx, auth, addAction(person, fields));
};

/**
 * Creates a person; the service validates the body.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The person (201)
 */
const createPerson = async (ctx, request, reply) => {
  const auth = authOf(request);
  const body = /** @type {any} */ (request.body ?? {});
  const beyond = Object.keys(body).find(key => !NEWCOMER_FIELDS.has(key));

  if (auth.role !== 'admin' && beyond) {
    throw forbidden(`only an owner may add somebody with ${beyond}`);
  }

  const projects = await ctx.services.projects.list();
  const person = await ctx.services.people.create(body, {
    check: confirmedAdd(ctx, auth, projects),
  });

  await audit(ctx.services, request, {
    action: 'person.create',
    target: person.id,
    data: request.body,
  });

  reply.status(201);

  return personView(auth, person);
};

/**
 * The check inside a change of a person: what it gives them needs a fresh
 * passkey, compared with the person as they are then.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @returns {PersonCheck} The check
 */
const confirmedChange = (ctx, auth) => (before, after, changes) => {
  assertChatAccountChange(auth, before.identities, after.identities);

  return assertConfirmed(ctx, auth, personAction(before, after, changes));
};

/**
 * Updates a person; the service validates the body. The last owner stays one,
 * and from the dashboard the last owner with a passkey too.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The person
 */
const updatePerson = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  const person = await ctx.services.people.update(
    id,
    /** @type {any} */ (request.body ?? {}),
    {
      keepLastPasskey: isPerson(auth),
      check: confirmedChange(ctx, auth),
    }
  );

  await audit(ctx.services, request, {
    action: 'person.update',
    target: person.id,
    data: request.body,
  });

  return person;
};

/**
 * The check inside removing a person, which takes every group from them.
 *
 * @param {Auth} auth - The caller
 * @param {{ id: string, name: string }[]} projects - Every project
 * @returns {RemovalCheck} The check
 */
const removalCheck = (auth, projects) => before =>
  assertGrants(auth, { before, after: null }, projects);

/**
 * Deletes a person with their passkeys, invites, Git accounts and API tokens,
 * and audits it under their name. Who is no owner may delete only whom they
 * could take every group from. From the dashboard, a person
 * holding the last passkeys stays: removing them would lock everybody out.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const deletePerson = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  const projects = await ctx.services.projects.list();
  const { person, passkeys, tokens, git } = await ctx.services.people.remove(
    id,
    {
      keepLastPasskey: isPerson(auth),
      check: removalCheck(auth, projects),
    }
  );
  await removeCliLogins(ctx.paths.home, git.logins);

  await audit(ctx.services, request, {
    action: 'person.delete',
    target: person.id,
    // The audit log masks any value whose key contains "token".
    data: {
      name: person.name,
      passkeys,
      accessRevoked: tokens,
      ...gitRemoved(git),
    },
  });

  reply.status(204);
};

/**
 * Links a chat identity to a person, for the CLI on the server.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The person (201)
 */
const linkIdentity = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = validate(identityBody, request.body, 'body');
  const person = await ctx.services.people.link(id, body.platform, body.id);

  await audit(ctx.services, request, {
    action: 'person.link',
    target: person.id,
    data: body,
  });

  reply.status(201);

  return person;
};

/**
 * Unlinks a chat identity from a person.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The person
 */
const unlinkIdentity = async (ctx, request) => {
  assertMayRemoveChats(authOf(request));
  const params = validate(identityParams, request.params, 'params');
  const person = await ctx.services.people.unlink(
    params.id,
    params.platform,
    params.platformId
  );

  await audit(ctx.services, request, {
    action: 'person.unlink',
    target: person.id,
    data: { platform: params.platform, id: params.platformId },
  });

  return person;
};

/**
 * Creates a code a person sends from chat to link that identity.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The code and its expiry (201)
 */
const createLinkCode = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = validate(linkCodeBody, request.body, 'body');
  const auth = authOf(request);
  assertOwnOrOwner(auth, id);
  const code = await ctx.services.people.createLinkCode(id, {
    ttlMs: body.ttlSec === undefined ? undefined : body.ttlSec * 1000,
    by: auth.via === 'socket' ? SERVER : (auth.personId ?? undefined),
    check: ownLinkCode(ctx, auth),
  });

  await audit(ctx.services, request, {
    action: 'person.link-code',
    target: code.personId,
  });

  reply.status(201);

  return code;
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/people',
    preHandler: requireWholeRead(),
    handler: listPeople,
  },
  {
    method: 'GET',
    url: '/people/:id',
    preHandler: requireWholeRead(),
    handler: getPerson,
  },
  {
    method: 'POST',
    url: '/people',
    noToken: true,
    preHandler: requireEverywhere('manage'),
    // Named as the service found them, inside the write.
    sensitive: { lines: ['access'] },
    handler: createPerson,
  },
  {
    method: 'PATCH',
    url: '/people/:id',
    noToken: true,
    preHandler: requireAdmin(),
    // Compared with the person as they are, inside the write.
    sensitive: { lines: ['access'] },
    handler: updatePerson,
  },
  {
    method: 'DELETE',
    url: '/people/:id',
    noToken: true,
    preHandler: requireEverywhere('manage'),
    handler: deletePerson,
  },
  {
    method: 'DELETE',
    url: '/people/:id/git/:item',
    noToken: true,
    preHandler: requireAdmin(),
    handler: removeGit,
  },
  {
    method: 'DELETE',
    url: '/people/:id/git-links/:item',
    noToken: true,
    preHandler: requireAdmin(),
    handler: removeGitLinkOf,
  },
  {
    method: 'POST',
    url: '/people/:id/identities',
    noToken: true,
    preHandler: requireServer(),
    handler: linkIdentity,
  },
  {
    method: 'DELETE',
    url: '/people/:id/identities/:platform/:platformId',
    noToken: true,
    preHandler: requireAdmin(),
    handler: unlinkIdentity,
  },
  {
    method: 'POST',
    url: '/people/:id/link-code',
    // Also anybody signed in, for themselves (`assertOwnOrOwner`).
    noToken: true,
    preHandler: requireInPerson(),
    sensitive: { lines: ['waysIn'], action: makesLinkCode },
    handler: createLinkCode,
  },
];

/**
 * People and their chat identities.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerPeopleRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
