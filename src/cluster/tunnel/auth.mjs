import { ERROR_STATUS } from '#core/constants.mjs';
import {
  forbidden,
  hasErrorCode,
  isVespiaryError,
  unauthenticated,
} from '#core/errors.mjs';

import { boundNode } from '../binding.mjs';

/** @import { IncomingMessage } from 'node:http' */
/** @import { Duplex } from 'node:stream' */
/** @import { FailureThrottle } from '#api/auth/types.d.ts' */
/** @import { Auth } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { NodeTunnel, TunnelPeer } from '../types.d.ts' */

const BEARER = /^Bearer\s+(\S+)\s*$/i;

/** Request headers an API call over the tunnel keeps from the upgrade. */
const FORWARDED = [
  'host',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
];

/**
 * The node a live `node` token stands for, or null for any other token.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} bearer - The raw token
 * @returns {Promise<string | null>} The bound node id
 */
const tokenNode = async (ctx, bearer) => {
  const token = await ctx.services.tokens.verify(bearer);

  if (!token) {
    throw unauthenticated('invalid or expired token');
  }

  if (token.role !== 'node') {
    throw forbidden('the tunnel needs a node token');
  }

  /** @type {Auth} */
  const auth = {
    role: 'node',
    actor: `token:${token.label}`,
    via: 'token',
    tokenId: token.id,
    scope: token.scope,
  };

  return boundNode(ctx.services, auth);
};

/**
 * The upgrade's headers an API call over the tunnel needs to see the same
 * host and protocol, so URLs the primary hands out (a job's MCP URL) match
 * what the node reached.
 *
 * @param {IncomingMessage} req - The upgrade request
 * @returns {Record<string, string>} The headers
 */
const forwardedHeaders = req => {
  /** @type {Record<string, string>} */
  const headers = {};

  for (const name of FORWARDED) {
    const value = req.headers[name];

    if (typeof value === 'string') {
      headers[name] = value;
    }
  }

  return headers;
};

/**
 * Who opens a tunnel: a live `node` token, bound to the registered node it
 * names in `x-vespiary-node`. Any other node id is refused, so a token can
 * only ever open its own node's tunnel.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {IncomingMessage} req - The upgrade request
 * @returns {Promise<TunnelPeer>} The node and how to call the API as it
 */
const authenticateTunnel = async (ctx, req) => {
  const match = BEARER.exec(req.headers.authorization ?? '');

  if (!match?.[1]) {
    throw unauthenticated('the tunnel needs a node token');
  }

  const bearer = match[1];
  const nodeId = await tokenNode(ctx, bearer);

  if (!nodeId || req.headers['x-vespiary-node'] !== nodeId) {
    throw forbidden(
      'this node token is not bound to that node: join the cluster first'
    );
  }

  await ctx.services.nodes.get(nodeId);

  return {
    nodeId,
    bearer,
    headers: forwardedHeaders(req),
    ip: req.socket.remoteAddress ?? '',
  };
};

/**
 * The node opening a tunnel (`authenticateTunnel`). Failed logins are throttled
 * per address, and only they are: behind a reverse proxy every node comes from
 * the same address as any stranger, whose failures must not keep it out.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FailureThrottle} throttle - The failed logins
 * @param {IncomingMessage} req - The upgrade request
 * @returns {Promise<TunnelPeer>} The node and how to call the API as it
 */
export const loginTunnel = async (ctx, throttle, req) => {
  try {
    const peer = await authenticateTunnel(ctx, req);

    return peer;
  } catch (error) {
    if (isVespiaryError(error)) {
      const ip = req.socket.remoteAddress ?? '';

      throttle.check(ip);
      throttle.fail(ip);
    }

    throw error;
  }
};

/**
 * Whether a tunnel may stay open: its token still live and bound to its node,
 * and the node still registered.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NodeTunnel} tunnel - The tunnel
 * @returns {Promise<boolean>} False once the token was revoked or the node
 * removed
 */
export const tunnelStillValid = async (ctx, tunnel) => {
  try {
    const nodeId = await tokenNode(ctx, tunnel.peer.bearer);

    if (nodeId !== tunnel.nodeId) {
      return false;
    }

    await ctx.services.nodes.get(nodeId);
  } catch (error) {
    const gone = ['E_UNAUTHENTICATED', 'E_FORBIDDEN', 'E_NOT_FOUND'].some(
      code => hasErrorCode(error, /** @type {any} */ (code))
    );

    if (gone) {
      if (hasErrorCode(error, 'E_NOT_FOUND')) {
        tunnel.closing = 'removed';
      }
      return false;
    }

    throw error;
  }

  return true;
};

/**
 * Answers a refused upgrade with a plain HTTP error, so the node sees the
 * status (404 from an older primary, 401, 403, 429).
 *
 * @param {Duplex} socket - The raw connection
 * @param {unknown} error - Why it is refused
 * @returns {void}
 */
export const refuseUpgrade = (socket, error) => {
  const known = isVespiaryError(error);
  const status = known ? (ERROR_STATUS[error.code] ?? 500) : 500;
  const body = JSON.stringify({
    error: known
      ? error.toJSON()
      : { code: 'E_INTERNAL', message: 'tunnel failed' },
  });

  socket.end(
    `HTTP/1.1 ${status} Tunnel refused\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  );
};
