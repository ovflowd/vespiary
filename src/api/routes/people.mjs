import { z } from 'zod';

import { PLATFORMS } from '#config/constants.mjs';

import { requireAdmin, requireRead } from '../auth/guard.mjs';
import { MAX_LINK_CODE_TTL_SEC } from '../constants.mjs';
import { audit, authOf, idParams, mountRoutes, validate } from '../helpers.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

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
 * Everyone Vespiary knows, with roles and chat identities.
 *
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<{ people: unknown[] }>} The people
 */
const listPeople = async ctx => {
  const people = await ctx.services.people.list();

  return { people };
};

/**
 * A person by id or name.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The person
 */
const getPerson = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  return ctx.services.people.get(id);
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
 * Updates a person; the service validates the body.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The person
 */
const updatePerson = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const person = await ctx.services.people.update(
    id,
    /** @type {any} */ (request.body ?? {})
  );

  await audit(ctx.services, request, {
    action: 'person.update',
    target: person.id,
    data: request.body,
  });

  return person;
};

/**
 * Deletes a person (admin only) with their passkeys and invites, and audits it
 * under their name. From the dashboard, a person holding the last passkeys
 * stays: removing them would lock everybody out.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const deletePerson = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  const { person, passkeys } = await ctx.services.people.remove(id, {
    keepLastPasskey: auth.via === 'web',
  });

  await audit(ctx.services, request, {
    action: 'person.delete',
    target: person.id,
    data: { name: person.name, passkeys },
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
    preHandler: requireRead(),
    handler: listPeople,
  },
  {
    method: 'GET',
    url: '/people/:id',
    preHandler: requireRead(),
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
