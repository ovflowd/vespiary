import { authOf } from '#api/auth/caller.mjs';
import { whileOwner } from '#api/auth/scope/stream-access.mjs';
import { validate } from '#api/validation.mjs';
import { signInQr, signInQrQuery } from '#core/qr.mjs';
import { requireTerms } from '#integrations/terms.mjs';
import { prepareDevice } from '#src/githosts/sign-in.mjs';

import { deviceBody, hostTypeOf } from './inputs.mjs';
import { idParams } from './manage-inputs.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { GitRouteContext } from './routes.mjs' */

/**
 * Labels can be shared by tokens and passkeys. Bind sign-ins to the caller
 * that started them and keep the label for the audit log.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string} The sign-in owner key
 */
const deviceOwner = request => {
  const auth = authOf(request);
  return `${auth.via}:${auth.tokenId ?? auth.sessionKey ?? auth.actor}`;
};

/**
 * Starts a device sign-in (admin): Vespiary's own, or gh or glab's.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The code to enter (201)
 */
export const startDevice = async (ctx, request, reply) => {
  const receipt = await requireTerms(ctx.services, request, '/git/device');
  const body = validate(deviceBody, request.body, 'body');
  const hostType = /** @type {'github' | 'gitlab'} */ (
    hostTypeOf(body.host, body.hostType)
  );
  const input = await prepareDevice(ctx, { ...body, hostType });
  reply.header('cache-control', 'no-store');
  const auth = authOf(request);
  const session = await ctx.devices.start(
    {
      receipt,
      key: deviceOwner(request),
      actor: auth.actor,
      /** @returns {Promise<boolean>} Whether they may still add accounts */
      holds: () => whileOwner(ctx.services, auth),
    },
    input
  );
  reply.status(201);

  return session;
};

/**
 * Reads a device sign-in, polling the host once.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The session
 */
export const pollDevice = (ctx, request, reply) => {
  reply.header('cache-control', 'no-store');
  const { id } = validate(idParams, request.params, 'params');

  return ctx.devices.pollNow(id, deviceOwner(request));
};

/**
 * The QR code of a waiting device sign-in's link, for its owner only, never
 * cached.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The link and its code
 */
export const deviceQr = (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const { format } = validate(signInQrQuery, request.query, 'query');
  reply.header('cache-control', 'no-store');

  return signInQr(ctx.devices.link(id, deviceOwner(request)), format);
};

/**
 * Cancels a device sign-in.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {unknown} The session
 */
export const cancelDevice = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  return ctx.devices.cancel(id, deviceOwner(request));
};
