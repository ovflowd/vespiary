import { isLoopbackAddress } from '#core/net.mjs';

import { FORWARDING_HEADERS, LOOPBACK_HOST } from './constants.mjs';

/** @import { FastifyRequest } from 'fastify' */

/**
 * Whether `/metrics` may be served without a token: over the unix socket, or
 * from loopback when nothing says the request was relayed. A reverse proxy on
 * the same host connects from loopback too, so a trusted proxy, a forwarding
 * header or a public Host name means the caller may be anywhere.
 *
 * @param {FastifyRequest & { isSocket?: boolean }} request - The request
 * @param {boolean | string | string[]} trustProxy - The API's
 * `listen.trustProxy`
 * @returns {boolean} True when the caller is on this host
 */
export const anonymousMetricsAllowed = (request, trustProxy) => {
  if (request.isSocket) {
    return true;
  }

  if (
    trustProxy !== false ||
    !isLoopbackAddress(request.socket.remoteAddress)
  ) {
    return false;
  }

  if (FORWARDING_HEADERS.some(name => request.headers[name] !== undefined)) {
    return false;
  }

  return LOOPBACK_HOST.test(request.headers.host ?? '');
};
