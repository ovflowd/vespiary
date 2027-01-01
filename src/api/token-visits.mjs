import { SAFE_METHODS } from './constants.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TokenVisit } from '#services/token-models.d.ts' */

/**
 * Every MCP call is a POST, most of which only read: the MCP server says which
 * change something (`tokenGuard.mark`).
 */
const MCP_PATH = '/mcp';

/**
 * Where a request came from. The address is Fastify's, which follows forwarding
 * headers only across the hops `listen.trustProxy` trusts. One with such a
 * header from a hop that is not trusted is marked: that hop may be a proxy which
 * hides its callers, or the caller itself.
 *
 * @param {FastifyRequest} request - The request
 * @returns {Parameters<ModuleContext['services']['tokenGuard']['arrive']>[1]}
 * The address, the client's name, whether it came with an untrusted header and
 * what its method does
 */
const originOf = request => ({
  address: request.ip,
  client: request.headers['user-agent'],
  relayed:
    request.headers['x-forwarded-for'] !== undefined &&
    (request.ips?.length ?? 1) === 1,
  kind:
    SAFE_METHODS.has(request.method) || request.routeOptions.url === MCP_PATH
      ? 'read'
      : 'change',
});

/**
 * Has the token guard see every request made with a token, from where it came
 * and how it ended. It refuses nothing. Register it after the hook that says
 * who is calling.
 *
 * @param {FastifyInstance} app - The Fastify instance
 * @param {ModuleContext['services']} services - The service layer
 * @returns {void}
 */
export const registerTokenVisits = (app, { tokenGuard }) => {
  /** @type {WeakMap<FastifyRequest, TokenVisit>} */
  const visits = new WeakMap();

  app.addHook('onRequest', async (request, reply) => {
    if (request.auth?.via !== 'token') {
      return;
    }

    const visit = tokenGuard.arrive(request.auth, originOf(request));

    visits.set(request, visit);
    // Not `onResponse`, which a caller that hangs up never reaches.
    reply.raw.once('close', () =>
      tokenGuard.leave(visit, reply.raw.statusCode)
    );
  });

  // After the body is read: what follows from its stream would not be part of
  // the visit. Takes a callback: what `done` goes on to run is.
  app.addHook('preHandler', (request, _reply, done) => {
    const visit = visits.get(request);

    if (visit) {
      tokenGuard.within(visit, done);
    } else {
      done();
    }
  });
};
