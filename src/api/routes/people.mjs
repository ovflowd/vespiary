import { z } from 'zod';

import { assertConfirmed } from '#access/sensitive.mjs';
import { PLATFORMS } from '#config/constants.mjs';
import { removeCliLogins } from '#git/cli-login.mjs';
import { removeOwnAccount } from '#git/routes-personal.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAdmin, requireWholeRead } from '../auth/guard.mjs';
import { gitRemoved } from '../auth/passkeys.mjs';
import { isPerson } from '../auth/rights.mjs';
import { MAX_LINK_CODE_TTL_SEC } from '../constants.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { addAction, identityWords, personAction } from '../sensitive-words.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { Person } from '#services/models.d.ts' */
/** @import { NewcomerCheck, PersonCheck } from '#services/people.mjs' */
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
 * A chat identity linked to a person.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction>} The action
 */
const links = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = validate(identityBody, request.body, 'body');
  const person = await ctx.services.people.get(id);

  return {
    line: 'waysIn',
    sentence: `Connect ${identityWords(body)} to ${person.name}`,
  };
};

/**
 * A code whose first sender is linked to a person.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction>} The action
 */
const makesLinkCode = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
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
 * @returns {unknown} The person, or the person without `identities` and
 * `identityNames`
 */
const personView = (auth, person) => {
  if (auth.role === 'admin') {
    return person;
  }

  const { identities, identityNames: _names, ...rest } = person;

  return { ...rest, platforms: Object.keys(identities) };
};

/**
 * Everyone Vespiary knows, with roles and, for an admin, chat identities.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ people: unknown[] }>} The people
 */
const listPeople = async (ctx, request) => {
  const auth = authOf(request);
  const people = await ctx.services.people.list();

  return { people: people.map(person => personView(auth, person)) };
};

/**
 * A person by id or name. An owner also sees where the person connected Git
 * accounts of their own and as whom, to remove one.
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

  return {
    ...person,
    git: accounts.map(account => ({
      id: account.id,
      host: account.host,
      login: account.lastCheck?.login ?? null,
    })),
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
 * The check inside adding a person, which always gives somebody rights. It
 * names the groups and projects as the service found them.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @returns {NewcomerCheck} The check
 */
const confirmedAdd = (ctx, auth) => (person, fields) =>
  assertConfirmed(ctx, auth, addAction(person, fields));

/**
 * Creates a person; the service validates the body.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The person (201)
 */
const createPerson = async (ctx, request, reply) => {
  const person = await ctx.services.people.create(
    /** @type {any} */ (request.body ?? {}),
    { check: confirmedAdd(ctx, authOf(request)) }
  );

  await audit(ctx.services, request, {
    action: 'person.create',
    target: person.id,
    data: request.body,
  });

  reply.status(201);

  return person;
};

/**
 * The check inside a change of a person: what it gives them needs a fresh
 * passkey, compared with the person as they are then.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @returns {PersonCheck} The check
 */
const confirmedChange = (ctx, auth) => (before, after, changes) =>
  assertConfirmed(ctx, auth, personAction(before, after, changes));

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
 * Deletes a person (admin only) with their passkeys, invites, Git accounts and
 * API tokens, and audits it under their name. From the dashboard, a person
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
  const { person, passkeys, tokens, git } = await ctx.services.people.remove(
    id,
    { keepLastPasskey: isPerson(auth) }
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
 * Links a chat identity to a person.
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
  const code = await ctx.services.people.createLinkCode(id, {
    ttlMs: body.ttlSec === undefined ? undefined : body.ttlSec * 1000,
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
    preHandler: requireAdmin(),
    // Named as the service found them, inside the write.
    sensitive: { lines: ['access'] },
    handler: createPerson,
  },
  {
    method: 'PATCH',
    url: '/people/:id',
    preHandler: requireAdmin(),
    // Compared with the person as they are, inside the write.
    sensitive: { lines: ['access', 'waysIn'] },
    handler: updatePerson,
  },
  {
    method: 'DELETE',
    url: '/people/:id',
    preHandler: requireAdmin(),
    handler: deletePerson,
  },
  {
    method: 'DELETE',
    url: '/people/:id/git/:item',
    preHandler: requireAdmin(),
    handler: removeGit,
  },
  {
    method: 'POST',
    url: '/people/:id/identities',
    preHandler: requireAdmin(),
    sensitive: { lines: ['waysIn'], action: links },
    handler: linkIdentity,
  },
  {
    method: 'DELETE',
    url: '/people/:id/identities/:platform/:platformId',
    preHandler: requireAdmin(),
    handler: unlinkIdentity,
  },
  {
    method: 'POST',
    url: '/people/:id/link-code',
    preHandler: requireAdmin(),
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
