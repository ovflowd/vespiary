import { isLoopbackAddress } from '#core/net.mjs';

import { FORWARDING_HEADER, LOOPBACK_HOST } from './constants.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { Services } from '#services/types.d.ts' */

/**
 * Whether people reach this instance at an address that is not this host's
 * own. A proxy may relay them from loopback without any header that says so.
 *
 * @param {Services} services - The service layer
 * @returns {Promise<boolean>} True once `instance.publicUrl` or one of
 * `dashboard.origins` names another host
 */
export const hasPublicAddress = async ({ settings }) => {
  const { publicUrl } = await settings.get('instance');
  const { origins } = await settings.get('dashboard');

  return [publicUrl ?? [], origins]
    .flat()
    .some(url => !LOOPBACK_HOST.test(new URL(url).host));
};

/**
 * Whether `/metrics` may be served without a token: over the unix socket, or
 * from loopback when nothing says the request was relayed. A reverse proxy on
 * the same host connects from loopback too, so a proxy in the config, a
 * forwarding header or a public Host name means the caller may be anywhere.
 *
 * @param {FastifyRequest & { isSocket?: boolean }} request - The request
 * @param {boolean | string | string[]} proxy - The API's `listen.trustProxy`,
 * or true when the instance has a public address (`hasPublicAddress`)
 * @returns {boolean} True when the caller is on this host
 */
export const anonymousMetricsAllowed = (request, proxy) => {
  if (request.isSocket) {
    return true;
  }

  if (proxy !== false || !isLoopbackAddress(request.socket.remoteAddress)) {
    return false;
  }

  if (Object.keys(request.headers).some(name => FORWARDING_HEADER.test(name))) {
    return false;
  }

  return LOOPBACK_HOST.test(request.headers.host ?? '');
};
