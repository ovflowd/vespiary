import { z } from 'zod';

import { shown } from '#access/sensitive.mjs';
import { forwardUrl, newForward, targetText } from '#cluster/forward-state.mjs';
import { NODE_CAPABILITIES } from '#config/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { isLoopbackAddress } from '#core/net.mjs';
import { NODE_NAME_MAX, randomNodeName } from '#core/node-name.mjs';
import { shellJoin, shellQuote } from '#core/shell.mjs';
import { forwardTarget } from '#services/forwards.mjs';

import { audit } from '../audit.mjs';
import { authOf, tokenOwnerOf } from '../auth/caller.mjs';
import { requireAdmin } from '../auth/guard.mjs';
import { dashboardBaseUrl } from '../auth/relying-party.mjs';
import { validate } from '../validation.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

/**
 * The variable the join command hands the code in, off the command line. Not
 * one the config reads: a daemon started where it is still set would join with
 * the code itself.
 */
const JOIN_TOKEN_VAR = 'VESPIARY_JOIN_CODE';

export const joinTokenBody = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(NODE_NAME_MAX)
    .regex(/^[\w.-]+$/, 'letters, digits, dots, dashes and underscores')
    .optional(),
  ttlSec: z.number().int().min(60).nullable().optional(),
  capabilities: z
    .array(z.enum(NODE_CAPABILITIES))
    .max(NODE_CAPABILITIES.length)
    .default(['agents']),
  url: z
    .url({ protocol: /^https?$/ })
    .max(500)
    .optional(),
  // A machine that cannot open this primary: the primary connects to it.
  forward: forwardTarget.optional(),
});

/**
 * The command that joins a machine to this primary, one option a line so
 * none breaks where a narrow screen wraps it. The token goes in an
 * environment variable, as `init` asks, so `ps` never shows it.
 *
 * @param {{ url: string, token: string, name?: string, capabilities: string[] }}
 * join - The primary's URL, the node token, the node's name and what it does
 * @returns {string} The command
 */
export const joinCommand = ({ url, token, name, capabilities }) =>
  [
    `${JOIN_TOKEN_VAR}=${shellQuote(token)}`,
    'vespiary init',
    shellJoin(['--join', url]),
    shellJoin(['--token', `env:${JOIN_TOKEN_VAR}`]),
    ...(name ? [shellJoin(['--node-name', name])] : []),
    shellJoin([
      '--capabilities',
      capabilities.length ? capabilities.join(',') : 'none',
    ]),
  ].join(' \\\n  ');

/**
 * What a joining machine would trip over at that URL.
 *
 * @param {string} url - The primary's URL in the command
 * @returns {string[]} The warnings, empty when it is fine
 */
const urlWarnings = url => {
  const { protocol, hostname } = new URL(url);
  const loopback = hostname === 'localhost' || isLoopbackAddress(hostname);

  if (loopback) {
    return [
      `${url} only reaches this primary from this machine: set instance.publicUrl, give the address other machines reach it at, or add a Linux machine with vespiary nodes add --ssh`,
    ];
  }

  return protocol === 'http:'
    ? [
        `${url} is plain http: init --join refuses it unless you add --insecure, for a private network you trust`,
      ]
    : [];
};

/**
 * A new machine, which gets jobs and what they need.
 *
 * @param {RouteContext} _ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction} The action
 */
const joins = (_ctx, request) => {
  const { name } = validate(joinTokenBody, request.body, 'body');

  return {
    line: 'commands',
    sentence: `Let a new machine join${name ? ` as ${shown(name)}` : ''}`,
  };
};

/**
 * When a machine's token ends at the latest. One made with an API token never
 * lasts longer than that token would.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {number | null} ttl - How long the machine should work, in ms
 * @returns {Promise<{ until: number | null, warnings: string[] }>} The time,
 * null for none, and a warning when it cuts what was asked for
 */
const latestEnd = async (ctx, request, ttl) => {
  const { tokenId } = authOf(request);

  if (!tokenId) {
    return { until: null, warnings: [] };
  }

  const { expiresAt: until } = await ctx.services.tokens.get(tokenId);

  if (until === null || (ttl !== null && ctx.clock.now() + ttl <= until)) {
    return { until, warnings: [] };
  }

  return {
    until,
    warnings: [
      `this machine's token ends on ${new Date(until).toISOString()}, with the API token that made it: add the machine from the dashboard to keep it longer`,
    ],
  };
};

/**
 * Creates the join code for a new machine and the command that joins it. The
 * code is in this answer only; it is audited like any token. For a machine that
 * cannot open this primary it also makes the key of the SSH connection to it,
 * which this primary then holds.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<Record<string, unknown>>} The code as `token`, the URL,
 * the command, warnings and the public key of an SSH connection (201)
 */
const createJoinToken = async (ctx, request, reply) => {
  const body = validate(joinTokenBody, request.body, 'body');

  if (ctx.config.cluster.mode === 'satellite') {
    throw conflict('a satellite takes no nodes: add them on its primary');
  }

  const instance = await ctx.services.settings.get('instance');
  const dashboard = await ctx.services.settings.get('dashboard');
  const ttl = body.ttlSec ? body.ttlSec * 1000 : null;
  const { until, warnings } = await latestEnd(ctx, request, ttl);
  const making = body.forward && newForward(ctx, body.forward);
  const forward = await making;
  const url = forward
    ? forwardUrl()
    : (body.url?.replace(/\/+$/, '') ??
      dashboardBaseUrl(request, {
        publicUrl: instance.publicUrl,
        origins: dashboard.origins,
        port: ctx.config.listen.port,
      }));
  const token = await ctx.services.joinCodes.create({
    ownerId: tokenOwnerOf(request),
    label: body.name ?? randomNodeName(),
    ttl,
    until,
    madeWith: authOf(request).tokenId,
    forward,
  });

  await audit(ctx.services, request, {
    action: 'token.create',
    target: token.id,
    data: {
      label: token.label,
      role: 'node',
      ttlSec: body.ttlSec,
      capabilities: body.capabilities,
      ...(forward && { sshTo: targetText(forward.target) }),
    },
  });

  reply.status(201);
  reply.header('cache-control', 'no-store');

  return {
    token,
    url,
    command: joinCommand({ url, token: token.token, ...body }),
    warnings: [...(forward ? [] : urlWarnings(url)), ...warnings],
    ...(forward && { forward: { publicKey: forward.publicKey } }),
  };
};

/** @type {RouteSpec[]} */
export const JOIN_ROUTES = [
  {
    method: 'POST',
    url: '/nodes/join-tokens',
    preHandler: requireAdmin(),
    sensitive: { lines: ['commands'], action: joins },
    handler: createJoinToken,
  },
];
