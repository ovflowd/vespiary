import { audit } from '#api/audit.mjs';
import { BASIC_AUTH_PREFIX, PUBLIC_BODY_LIMIT } from '#api/constants.mjs';
import { mountRoutes } from '#api/mount-routes.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { notFound } from '#core/errors.mjs';
import { TOKEN_PERMISSIONS } from '#services/constants.mjs';

import { requireAdmin } from '../guard.mjs';
import {
  authenticateClient,
  clientCredentials,
  clientView,
  registerClient,
} from './clients.mjs';
import { answerConsent, showConsent } from './consent.mjs';
import {
  CLIENT_AUTH_METHODS,
  FORM_BODY_LIMIT,
  OAUTH_ROLES,
  OAUTH_DOCS_URL,
  PATHS,
  REGISTER_RATE_LIMIT,
} from './constants.mjs';
import { isOAuthError, OAuthError } from './errors.mjs';
import { parseParams, revokeForm, tokenForm } from './forms.mjs';
import {
  exchangeCode,
  refreshGrant,
  revokeQuietly,
  revokeToken,
  tokenScope,
} from './grants.mjs';
import { issuerOf, resourceOf } from './site.mjs';
import { createOAuthStore } from './store.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { OAuthStore } from './store.mjs' */
/** @import { OAuthDeps, OAuthHandler } from './types.d.ts' */

/** Headers that let browser-based clients read the public endpoints. */
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers':
    'authorization, content-type, mcp-protocol-version',
  'access-control-max-age': '600',
};

/**
 * Authorization server metadata (RFC 8414).
 *
 * @param {string} issuer - The issuer
 * @returns {Record<string, unknown>} The metadata
 */
const serverMetadata = issuer => ({
  issuer,
  authorization_endpoint: `${issuer}${PATHS.authorize}`,
  token_endpoint: `${issuer}${PATHS.token}`,
  registration_endpoint: `${issuer}${PATHS.register}`,
  revocation_endpoint: `${issuer}${PATHS.revoke}`,
  response_types_supported: ['code'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
  revocation_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
  scopes_supported: [...OAUTH_ROLES, ...TOKEN_PERMISSIONS],
  authorization_response_iss_parameter_supported: true,
  service_documentation: OAUTH_DOCS_URL,
});

/**
 * Protected resource metadata for `/mcp` (RFC 9728).
 *
 * @param {string} issuer - The issuer
 * @returns {Record<string, unknown>} The metadata
 */
const resourceMetadata = issuer => ({
  resource: resourceOf(issuer),
  authorization_servers: [issuer],
  scopes_supported: [...OAUTH_ROLES, ...TOKEN_PERMISSIONS],
  bearer_methods_supported: ['header'],
  resource_name: 'Vespiary',
  resource_documentation: OAUTH_DOCS_URL,
});

/**
 * Parses an `application/x-www-form-urlencoded` body into an object. A
 * parameter sent twice becomes an array, which the forms' schemas refuse:
 * OAuth parameters must not repeat (RFC 6749 §3.1), and taking the last one
 * would let a request say two things.
 *
 * @param {FastifyRequest} _request - The request
 * @param {string | Buffer} body - The raw body
 * @param {(error: Error | null, value?: unknown) => void} done - The callback
 * @returns {void}
 */
const parseForm = (_request, body, done) => {
  /** @type {Map<string, string | string[]>} */
  const fields = new Map();

  for (const [name, value] of new URLSearchParams(String(body))) {
    const seen = fields.get(name);

    fields.set(name, seen === undefined ? value : [seen, value].flat());
  }

  done(null, Object.fromEntries(fields));
};

/**
 * Wraps an OAuth endpoint: OAuth errors answer in OAuth's shape (RFC 6749
 * §5.2), uncached; anything else goes to the API's error handler.
 *
 * @param {OAuthDeps} deps - The module context and the store
 * @param {OAuthHandler} handler - The endpoint
 * @returns {(request: FastifyRequest, reply: FastifyReply) => Promise<unknown>}
 * The route handler
 */
const endpoint = (deps, handler) =>
  async function oauthHandler(request, reply) {
    reply.headers({ ...CORS, 'cache-control': 'no-store' });

    try {
      const answer = await handler(deps, request, reply);

      return answer;
    } catch (error) {
      if (!isOAuthError(error)) {
        throw error;
      }

      if (
        error.status === 401 &&
        BASIC_AUTH_PREFIX.test(request.headers.authorization ?? '')
      ) {
        reply.header('www-authenticate', 'Basic realm="vespiary"');
      }

      return reply
        .status(error.status)
        .send({ error: error.error, error_description: error.message });
    }
  };

/**
 * `POST /oauth/token`: redeems a code or a refresh token.
 *
 * @type {OAuthHandler}
 */
const token = async ({ ctx, store }, request) => {
  const form = parseParams(tokenForm, request.body);
  const client = await authenticateClient(
    store,
    clientCredentials(request.headers.authorization, form)
  );
  const deps = { services: ctx.services, store, clock: ctx.clock };
  const grantType = form.grant_type;

  if (grantType === 'authorization_code') {
    const tokens = await exchangeCode(deps, client, form);

    await ctx.services.audit.record({
      actor: `oauth:${client.id}`,
      via: 'oauth',
      action: 'oauth.token',
      target: client.id,
      data: { client: client.name, scope: tokens.scope },
    });

    return tokens;
  }

  if (grantType === 'refresh_token') {
    return refreshGrant(deps, client, form);
  }

  throw new OAuthError(
    'unsupported_grant_type',
    'grant_type must be authorization_code or refresh_token'
  );
};

/**
 * `POST /oauth/revoke`: ends a token the client holds (RFC 7009).
 *
 * @type {OAuthHandler}
 */
const revoke = async ({ ctx, store }, request) => {
  const form = parseParams(revokeForm, request.body);
  const client = await authenticateClient(
    store,
    clientCredentials(request.headers.authorization, form)
  );

  await revokeToken(
    { services: ctx.services, store, clock: ctx.clock },
    client,
    form
  );

  return {};
};

/**
 * `POST /oauth/register`: dynamic client registration (RFC 7591).
 *
 * @type {OAuthHandler}
 */
const register = async ({ ctx, store }, request, reply) => {
  const registered = await registerClient(
    { store, clock: ctx.clock },
    request.body
  );

  await ctx.services.audit.record({
    actor: 'anonymous',
    via: 'oauth',
    action: 'oauth.client.register',
    target: String(registered.client_id),
    data: { client: registered.client_name },
  });
  reply.status(201);

  return registered;
};

/**
 * Mounts the authorization server and the protected resource metadata at
 * the root: discovery, registration, the consent page, the token and
 * revocation endpoints. The consent page needs a dashboard session; the
 * rest are public, as OAuth expects.
 *
 * @param {FastifyInstance} app - The root scope
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
export const registerOAuthRoutes = async (app, ctx) => {
  const deps = { ctx, store: createOAuthStore(ctx) };

  await app.register(async scope => {
    scope.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: FORM_BODY_LIMIT },
      parseForm
    );

    for (const path of [
      PATHS.protectedResource,
      `${PATHS.protectedResource}${PATHS.resource}`,
    ]) {
      scope.get(
        path,
        endpoint(deps, async (_deps, request) => {
          const issuer = await issuerOf(ctx, request);

          return resourceMetadata(issuer);
        })
      );
    }

    scope.get(
      PATHS.authorizationServer,
      endpoint(deps, async (_deps, request) => {
        const issuer = await issuerOf(ctx, request);

        return serverMetadata(issuer);
      })
    );
    scope.post(
      PATHS.register,
      {
        bodyLimit: PUBLIC_BODY_LIMIT,
        config: { rateLimit: REGISTER_RATE_LIMIT },
      },
      endpoint(deps, register)
    );
    const open = { bodyLimit: PUBLIC_BODY_LIMIT };
    scope.post(PATHS.token, open, endpoint(deps, token));
    scope.post(PATHS.revoke, open, endpoint(deps, revoke));

    for (const path of [PATHS.register, PATHS.token, PATHS.revoke]) {
      scope.options(path, async (_request, reply) =>
        reply.status(204).headers(CORS).send()
      );
    }

    // A browser loads and posts this page without the dashboard's key, so the
    // answer carries it in the form (`answerConsent`).
    scope.get(
      PATHS.authorize,
      { config: { sessionProof: 'cookie' } },
      (request, reply) => showConsent(deps, request, reply)
    );
    scope.post(
      PATHS.authorize,
      { ...open, config: { sessionProof: 'cookie' } },
      (request, reply) => answerConsent(deps, request, reply)
    );
  });
};

/**
 * Lists the registered MCP clients with their live grants.
 *
 * @param {ModuleContext & { store: OAuthStore }} ctx - The context and store
 * @returns {Promise<{ clients: unknown[] }>} The clients
 */
const listClients = async ctx => {
  const clients = await ctx.store.listClients();
  const views = [];

  for (const client of clients) {
    const view = await clientView(ctx.store, client);

    views.push(view);
  }

  return { clients: views };
};

/**
 * Removes a client: its refresh tokens, its access tokens and itself.
 *
 * @param {ModuleContext & { store: OAuthStore }} ctx - The context and store
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const removeClient = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const client = await ctx.store.getClient(id);

  if (!client) {
    throw notFound(`MCP client ${id} not found`);
  }

  const grants = await ctx.store.removeClient(id);

  for (const grant of grants) {
    await revokeQuietly(ctx.services, grant.accessTokenId);
  }

  const revoked = await ctx.services.tokens.revokeScope(tokenScope(id));

  await audit(ctx.services, request, {
    action: 'oauth.client.remove',
    target: id,
    data: { client: client.name, grants: grants.length, tokens: revoked },
  });
  reply.status(204);
};

/** @type {RouteSpec<ModuleContext & { store: OAuthStore }>[]} */
const ADMIN_ROUTES = [
  {
    method: 'GET',
    url: '/mcp/clients',
    preHandler: requireAdmin(),
    handler: listClients,
  },
  {
    method: 'DELETE',
    url: '/mcp/clients/:id',
    preHandler: requireAdmin(),
    handler: removeClient,
  },
];

/**
 * The admin API over OAuth clients, under /api/v1.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
export const registerOAuthAdminRoutes = async (app, ctx) => {
  mountRoutes(app, { ...ctx, store: createOAuthStore(ctx) }, ADMIN_ROUTES);
};
