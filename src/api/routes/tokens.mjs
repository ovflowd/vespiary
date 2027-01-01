import { z } from 'zod';

import { listed, quoted, shown } from '#access/sensitive.mjs';
import { forbidden, invalid, notFound } from '#core/errors.mjs';
import { HAND_TOKEN_ROLES, TOKEN_PERMISSIONS } from '#services/constants.mjs';
import { tokenLabelSchema } from '#services/person-tokens.mjs';
import { TOKEN_ADDRESS_MAX } from '#services/token-guard-constants.mjs';

import { audit } from '../audit.mjs';
import { authOf, tokenOwnerOf } from '../auth/caller.mjs';
import { requireInPerson } from '../auth/guard.mjs';
import { OAUTH_SCOPE_PREFIX } from '../auth/oauth/constants.mjs';
import { endSignIn } from '../auth/oauth/grants.mjs';
import { createOAuthStore } from '../auth/oauth/store.mjs';
import { ACTION_TEXT } from '../auth/rights.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { queryFlag } from '../query-schemas.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { TokenPermission } from '#services/types.d.ts' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const createBody = z
  .strictObject({
    label: tokenLabelSchema,
    permissions: z
      .array(z.enum(TOKEN_PERMISSIONS))
      .max(TOKEN_PERMISSIONS.length)
      .optional()
      .describe(
        'What it may do of what its person may; with none it only reads. `owner` is everything an owner can do.'
      ),
    person: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe(
        'Whose it is, by id or name. On the server only, where the one owner is meant unless given: everybody makes their own.'
      ),
    role: z
      .enum(HAND_TOKEN_ROLES)
      .optional()
      .describe(
        'Instead of `permissions`: `node`, a token for a machine, which belongs to nobody.'
      ),
    ttlSec: z
      .number()
      .int()
      .min(60)
      .nullable()
      .optional()
      .describe(
        "How long it lives; null for good. Unless given, 90 days for a person's, for good for a machine's."
      ),
    scope: z
      .string()
      .min(1)
      .max(200)
      .refine(
        scope => !scope.startsWith(OAUTH_SCOPE_PREFIX),
        `an ${OAUTH_SCOPE_PREFIX} scope is only for MCP clients that sign in`
      )
      .optional(),
  })
  .refine(
    ({ role, permissions }) =>
      (role === undefined) !== (permissions === undefined),
    { path: ['permissions'], message: 'give either permissions or a role' }
  )
  .refine(
    ({ role, person, scope }) =>
      role === undefined ? scope === undefined : person === undefined,
    'a person is for permissions, and a scope for a role'
  );

export const listQuery = z.object({ all: queryFlag });

export const allowBody = z.strictObject({
  address: z
    .string()
    .min(1)
    .max(TOKEN_ADDRESS_MAX)
    .describe('The address, as the list of tokens shows it.'),
});

/**
 * Lists API tokens, never their plaintext: all for owners, their own for
 * anybody else. Each with where it was used from, once it was seen.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ tokens: unknown[], reportsUntil?: number }>} The tokens,
 * and until when the guard only reports an unknown address
 */
const listTokens = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const auth = authOf(request);
  const tokens = await ctx.services.tokens.list({
    includeRevoked: query.all,
    ...(auth.role !== 'admin' && { personId: String(auth.personId) }),
  });
  const used = await ctx.services.tokenGuard.usedFrom();
  const until = await ctx.services.tokenGuard.reportsUntil();

  return {
    tokens: tokens.map(token => ({ ...token, used: used.get(token.id) })),
    ...(until && until > ctx.clock.now() && { reportsUntil: until }),
  };
};

/**
 * What a list allows, for the prompt.
 *
 * @param {readonly TokenPermission[]} permissions - The list
 * @returns {string} e.g. `may change the queue and decide approvals`
 */
export const allows = permissions => {
  if (permissions.includes('owner')) {
    return 'has full access and may approve landings, but cannot give rights or make tokens';
  }

  // Both ways to approve a landing also take a right to answer jobs.
  const answers = permissions.some(item =>
    ['steer', 'operate', 'manage'].includes(item)
  );
  const texts = Object.entries(ACTION_TEXT).flatMap(([action, text]) => {
    if (!permissions.some(item => item === action)) {
      return [];
    }
    return [
      action === 'approve' && answers ? `${text}, landings included` : text,
    ];
  });

  return texts.length > 0 ? `may ${listed(texts)}` : 'only reads';
};

/**
 * Making a token: whoever holds it needs no passkey any more.
 *
 * @param {RouteContext} _ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction} The action
 */
const makes = (_ctx, request) => {
  const {
    label,
    role,
    permissions = [],
  } = validate(createBody, request.body, 'body');

  assertRole(request, role);

  return {
    line: 'tokens',
    sentence: `Make a token for ${quoted(label)} that ${role ? 'joins a machine' : allows(permissions)}`,
  };
};

/**
 * Refuses a token with a role, which lets a machine join, to whoever may not
 * make one: the CLI on the server and owners may.
 *
 * @param {FastifyRequest} request - The request
 * @param {string | undefined} role - The role it asks for
 * @returns {void}
 */
const assertRole = (request, role) => {
  const auth = authOf(request);

  if (!role || auth.via === 'socket') {
    return;
  }

  if (auth.role !== 'admin') {
    throw forbidden('only an owner can let a machine join');
  }
};

/**
 * Whose a new token is: everybody makes their own, and the CLI on the server
 * anybody's.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {string | undefined} person - Whom it names, by id or name
 * @returns {Promise<string>} The person's id
 */
export const personOf = async ({ services }, request, person) => {
  const { via, personId } = authOf(request);

  if (person !== undefined) {
    const { id } = await services.people.get(person);

    if (via !== 'socket' && id !== personId) {
      throw forbidden('everybody makes their own tokens');
    }

    return id;
  }

  if (personId) {
    return personId;
  }

  const [owner, ...others] = await services.people.withRoles(['owner']);

  if (!owner || others.length > 0) {
    throw invalid('say whose token it is: `--for <name>`');
  }

  return owner.id;
};

/**
 * Creates a token. The plaintext token is in this response only; it is
 * stored as a SHA-256 digest.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The token with its plaintext (201)
 */
const createToken = async (ctx, request, reply) => {
  const body = validate(createBody, request.body, 'body');
  const { label, role, permissions, ttlSec, scope } = body;
  const { tokens } = ctx.services;
  const ttl = ttlSec ? ttlSec * 1000 : ttlSec;
  let created;

  if (role) {
    created = await tokens.create({
      ownerId: tokenOwnerOf(request),
      label,
      role,
      ttl,
      scope: scope ?? null,
    });
  } else {
    const personId = await personOf(ctx, request, body.person);

    created = await tokens.createFor({
      personId,
      label,
      permissions: permissions ?? [],
      ttl,
    });
  }

  await audit(ctx.services, request, {
    action: 'token.create',
    target: created.id,
    data: {
      label,
      ...(role ? { role } : { permissions }),
      ...('person' in created && { personId: created.person.id }),
      ttlSec,
    },
  });

  reply.status(201);
  reply.header('cache-control', 'no-store');

  return created;
};

/**
 * A token the caller may act on: an owner any, anybody else their own.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {string} id - The token
 * @returns {Promise<{ id: string, label: string }>} The token
 */
const ownToken = async (ctx, request, id) => {
  const auth = authOf(request);
  const tokens = await ctx.services.tokens.list({
    includeRevoked: true,
    ...(auth.role !== 'admin' && { personId: String(auth.personId) }),
  });
  const token = tokens.find(item => item.id === id);

  if (!token) {
    throw notFound(`token ${id} not found`);
  }

  return token;
};

/**
 * Letting a token act from an address: what the guard held there then goes
 * through.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction>} The action
 */
const lets = async (ctx, request) => {
  const id = validate(idParams, request.params, 'params').id;
  const address = validate(allowBody, request.body, 'body').address;
  const token = await ownToken(ctx, request, id);

  return {
    line: 'tokens',
    sentence: `Let the token ${quoted(token.label)} act from ${shown(address)}`,
  };
};

/**
 * Allows a token from an address and audits it. No token can: a person ends
 * what the guard holds.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const allowToken = async (ctx, request, reply) => {
  const id = validate(idParams, request.params, 'params').id;
  const address = validate(allowBody, request.body, 'body').address;
  const auth = authOf(request);

  await ownToken(ctx, request, id);
  await ctx.services.tokenGuard.allow({
    tokenId: id,
    address,
    by: auth.personId ?? auth.actor,
  });
  await audit(ctx.services, request, {
    action: 'token.allow',
    target: id,
    data: { address },
  });

  reply.status(204);
};

/**
 * Revokes a token and audits it: an owner any, anybody else their own. The
 * token of a client that signed in ends that sign-in.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const revokeToken = async (ctx, request, reply) => {
  const id = validate(idParams, request.params, 'params').id;

  if (authOf(request).role !== 'admin') {
    await ownToken(ctx, request, id);
  }

  // Before the token: should this fail, it is still listed to revoke again.
  const signIn = await endSignIn(
    {
      services: ctx.services,
      store: createOAuthStore(ctx),
      clock: ctx.clock,
    },
    id
  );

  await ctx.services.tokens.revoke(id);
  await audit(ctx.services, request, {
    action: 'token.revoke',
    target: id,
    ...(signIn && {
      data: { client: signIn.clientId, grant: signIn.grantId },
    }),
  });

  reply.status(204);
};

const inPerson = requireInPerson();

/** @type {RouteSpec[]} */
const ROUTES = [
  { method: 'GET', url: '/tokens', preHandler: inPerson, handler: listTokens },
  {
    method: 'POST',
    url: '/tokens',
    preHandler: inPerson,
    sensitive: { lines: ['tokens'], action: makes },
    handler: createToken,
  },
  {
    method: 'POST',
    url: '/tokens/:id/allow',
    preHandler: inPerson,
    noToken: true,
    sensitive: { lines: ['tokens'], action: lets },
    handler: allowToken,
  },
  {
    method: 'DELETE',
    url: '/tokens/:id',
    preHandler: inPerson,
    handler: revokeToken,
  },
];

/**
 * API tokens: everybody's own, and all of them for owners.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerTokenRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
