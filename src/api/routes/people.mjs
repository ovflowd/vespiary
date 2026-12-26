import { z } from 'zod';

import { PLATFORMS } from '#config/constants.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAdmin, requireWholeRead } from '../auth/guard.mjs';
import { MAX_LINK_CODE_TTL_SEC } from '../constants.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Person } from '#services/models.d.ts' */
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

export const linkCodeBody = z.strictObject({
  ttlSec: z.number().int().min(60).max(MAX_LINK_CODE_TTL_SEC).optional(),
});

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
 * A person by id or name.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The person
 */
const getPerson = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const person = await ctx.services.people.get(id);

  return personView(authOf(request), person);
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
  const person = await ctx.services.people.create(
    /** @type {any} */ (request.body ?? {})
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
 * Updates a person; the service validates the body. The last owner stays one,
 * and from the dashboard the last owner with a passkey too.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The person
 */
const updatePerson = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const person = await ctx.services.people.update(
    id,
    /** @type {any} */ (request.body ?? {}),
    { keepLastPasskey: authOf(request).via === 'web' }
  );

  await audit(ctx.services, request, {
    action: 'person.update',
    target: person.id,
    data: request.body,
  });

  return person;
};

/**
 * Deletes a person (admin only) with their passkeys, invites and API tokens,
 * and audits it under their name. From the dashboard, a person holding the
 * last passkeys stays: removing them would lock everybody out.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const deletePerson = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  const { person, passkeys, tokens } = await ctx.services.people.remove(id, {
    keepLastPasskey: auth.via === 'web',
  });

  await audit(ctx.services, request, {
    action: 'person.delete',
    target: person.id,
    // The audit log masks any value whose key contains "token".
    data: { name: person.name, passkeys, accessRevoked: tokens },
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
    handler: createPerson,
  },
  {
    method: 'PATCH',
    url: '/people/:id',
    preHandler: requireAdmin(),
    handler: updatePerson,
  },
  {
    method: 'DELETE',
    url: '/people/:id',
    preHandler: requireAdmin(),
    handler: deletePerson,
  },
  {
    method: 'POST',
    url: '/people/:id/identities',
    preHandler: requireAdmin(),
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
