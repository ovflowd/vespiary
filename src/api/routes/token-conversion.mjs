import { z } from 'zod';

import { quoted } from '#access/sensitive.mjs';
import { forbidden, notFound } from '#core/errors.mjs';
import { TOKEN_PERMISSIONS } from '#services/constants.mjs';
import { accessSchema } from '#services/person-tokens.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAdmin } from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { idParams, validate } from '../validation.mjs';
import { allows, allowsAccess, personOf } from './tokens.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const convertBody = z.strictObject({
  access: accessSchema
    .optional()
    .describe(
      'Instead of `permissions`: the switches it gets, no more than its role had.'
    ),
  permissions: z
    .array(z.enum(TOKEN_PERMISSIONS))
    .max(TOKEN_PERMISSIONS.length)
    .optional()
    .describe(
      'What it may do as its person, never more than its role had: none for `observer`; `ask`, `request`, `queue`, `steer` and `operate` for `operator`; anything for `admin`. All of that unless given.'
    ),
  person: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'Whose it becomes, by id or name. On the server only, where the one owner is meant unless given: on the dashboard it becomes your own. A token that a person made can only become theirs.'
    ),
  ttlSec: z
    .number()
    .int()
    .min(60)
    .nullable()
    .optional()
    .describe(
      'How long it lives from now, never past the end it had; null for as long as that. 90 days unless given.'
    ),
});

/**
 * Whose the token becomes: the person at the dashboard, and on the server
 * whoever is named.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {string | undefined} person - Whom it names
 * @returns {Promise<string>} The person's id
 */
const newOwner = async (ctx, request, person) => {
  const { via } = authOf(request);

  if (via !== 'socket' && person !== undefined) {
    throw forbidden(
      'a token you convert here becomes your own: only the server names somebody else'
    );
  }

  return personOf(ctx, request, person);
};

/**
 * Converting a token: what it then does needs no passkey any more.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction>} The action
 */
const converts = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const { permissions, access } = validate(convertBody, request.body, 'body');
  const { tokens } = ctx.services;
  const listed = await tokens.list();
  const token = listed.find(item => item.id === id);

  if (!token) {
    throw notFound(`token ${id} not found`);
  }

  const granted = permissions ?? token.convertibleTo ?? [];

  return {
    line: 'tokens',
    sentence: `Turn the old token ${quoted(token.label)} into one that acts as you and ${access ? allowsAccess(access) : allows(granted)}`,
  };
};

/**
 * Turns an old role token into a person's and audits it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} What the token is now
 */
const convertToken = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = validate(convertBody, request.body, 'body');
  const { ttlSec } = body;
  const personId = await newOwner(ctx, request, body.person);
  const done = await ctx.services.tokenConversion.convert({
    id,
    personId,
    permissions: body.permissions,
    access: body.access,
    ttl: ttlSec ? ttlSec * 1000 : ttlSec,
    inPerson: authOf(request).via !== 'socket',
  });

  await audit(ctx.services, request, {
    action: 'token.convert',
    target: id,
    data: {
      label: done.label,
      role: done.role,
      permissions: done.permissions,
      ...(done.access && { access: done.access }),
      personId,
      expiresAt: done.expiresAt,
      joinCodes: done.joinCodes,
      drops: done.drops,
    },
  });

  return done;
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'POST',
    url: '/tokens/:id/convert',
    noToken: true,
    preHandler: requireAdmin(),
    sensitive: { lines: ['tokens'], action: converts },
    handler: convertToken,
  },
];

/**
 * Old role tokens, which an owner turns into their own one by one.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerTokenConversionRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
