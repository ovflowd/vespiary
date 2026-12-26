import { z } from 'zod';

import { NODE_CAPABILITIES } from '#config/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { isLoopbackAddress } from '#core/net.mjs';
import { NODE_NAME_MAX, randomNodeName } from '#core/node-name.mjs';
import { shellJoin, shellQuote } from '#core/shell.mjs';

import { audit } from '../audit.mjs';
import { tokenOwnerOf } from '../auth/caller.mjs';
import { requireAdmin } from '../auth/guard.mjs';
import { dashboardBaseUrl } from '../auth/relying-party.mjs';
import { validate } from '../validation.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

/** The variable the join command hands the token in, off the command line. */
const JOIN_TOKEN_VAR = 'VESPIARY_NODE_TOKEN';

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
      `${url} only reaches this primary from this machine: set instance.publicUrl, or give the address other machines reach it at`,
    ];
  }

  return protocol === 'http:'
    ? [
        `${url} is plain http: init --join refuses it unless you add --insecure, for a private network you trust`,
      ]
    : [];
};

/**
 * Creates a `node` token for a new machine and the command that joins it.
 * The token is in this answer only; it is audited like any token.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<Record<string, unknown>>} The token, the URL, the
 * command and warnings (201)
 */
const createJoinToken = async (ctx, request, reply) => {
  const body = validate(joinTokenBody, request.body, 'body');

  if (ctx.config.cluster.mode === 'satellite') {
    throw conflict('a satellite takes no nodes: add them on its primary');
  }

  const instance = await ctx.services.settings.get('instance');
  const dashboard = await ctx.services.settings.get('dashboard');
  const url =
    body.url?.replace(/\/+$/, '') ??
    dashboardBaseUrl(request, {
      publicUrl: instance.publicUrl,
      origins: dashboard.origins,
      port: ctx.config.listen.port,
    });
  const token = await ctx.services.tokens.create({
    ownerId: tokenOwnerOf(request),
    label: body.name ?? randomNodeName(),
    role: 'node',
    ttl: body.ttlSec ? body.ttlSec * 1000 : null,
  });

  await audit(ctx.services, request, {
    action: 'token.create',
    target: token.id,
    data: {
      label: token.label,
      role: 'node',
      ttlSec: body.ttlSec,
      capabilities: body.capabilities,
    },
  });

  reply.status(201);
  reply.header('cache-control', 'no-store');

  return {
    token,
    url,
    command: joinCommand({ url, token: token.token, ...body }),
    warnings: urlWarnings(url),
  };
};

/** @type {RouteSpec[]} */
export const JOIN_ROUTES = [
  {
    method: 'POST',
    url: '/nodes/join-tokens',
    preHandler: requireAdmin(),
    handler: createJoinToken,
  },
];
