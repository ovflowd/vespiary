import { quoted } from '#access/sensitive.mjs';
import { audit } from '#api/audit.mjs';
import { authOf } from '#api/auth/caller.mjs';
import { requireAdmin } from '#api/auth/guard.mjs';
import { validate } from '#api/validation.mjs';
import { drawQr } from '#core/qr.mjs';

import { keepFromTokens } from './channel-store.mjs';
import { channelParams, pairBody, qrQuery, testBody } from './schemas.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { MessagingRouteContext, PairingInfo } from '../types.d.ts' */

/**
 * Renders a pairing QR payload here, so the dashboard (SVG) and the CLI
 * (terminal) need no QR code of their own.
 *
 * @param {PairingInfo} info - The pairing state
 * @param {'raw' | 'svg' | 'terminal'} format - How to render the QR
 * @returns {Promise<PairingInfo & { svg?: string, terminal?: string }>} The
 * state, with the rendered QR
 */
const renderPairing = async (info, format) => {
  if (!info.qr || format === 'raw') {
    return info;
  }

  const drawing = await drawQr(info.qr, format);

  return format === 'svg'
    ? { ...info, svg: drawing }
    : { ...info, terminal: drawing };
};

/**
 * Sends a test message to a channel's group.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ ok: true, messageId: string }>} The message sent
 */
const sendTest = async (ctx, request) => {
  const { id } = validate(channelParams, request.params, 'params');
  const { text } = validate(testBody, request.body, 'test');
  const result = await ctx.hub().test(id, text);

  await audit(ctx.services, request, {
    action: 'messaging.channel.test',
    target: id,
  });

  return result;
};

/**
 * Linking a phone: whoever holds it reads what is written to the bot, and
 * names the senders.
 *
 * @param {MessagingRouteContext} _ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction} The action
 */
const linksPhone = (_ctx, request) => {
  const { id } = validate(channelParams, request.params, 'params');

  return {
    line: 'commands',
    sentence: `Link a WhatsApp phone to ${quoted(id)}`,
  };
};

/**
 * Reading the code that links a phone, which a new channel shows without
 * being asked. Without one there is nothing to protect.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction | null} The action
 */
const readsCode = (ctx, request) => {
  const { id } = validate(channelParams, request.params, 'params');
  const info = ctx.hub().qr(id);

  return info.qr || info.code ? linksPhone(ctx, request) : null;
};

/**
 * Opens a pairing window (QR, or a code for a phone number).
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<PairingInfo>} The pairing state, QR rendered as asked
 */
const pair = async (ctx, request) => {
  const { id } = validate(channelParams, request.params, 'params');
  const body = validate(pairBody, request.body, 'pairing');
  const info = await ctx.hub().pair(id, { phone: body.phone ?? null });

  await audit(ctx.services, request, {
    action: 'messaging.channel.pair',
    target: id,
    data: { byCode: Boolean(body.phone) },
  });

  return renderPairing(info, body.format);
};

/**
 * The current pairing QR or code; never cached.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<PairingInfo>} The pairing state, QR rendered as asked
 */
const qr = async (ctx, request, reply) => {
  const { id } = validate(channelParams, request.params, 'params');
  const { format } = validate(qrQuery, request.query, 'query');

  reply.header('cache-control', 'no-store');

  return renderPairing(ctx.hub().qr(id), format);
};

/**
 * Lists the groups the bot can post in.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ groups: object[] }>} The groups
 */
const groups = async (ctx, request) => {
  const { id } = validate(channelParams, request.params, 'params');
  const list = await ctx.hub().groups(id);

  return { groups: list };
};

/**
 * Lists the members of the channel's group.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ members: object[] }>} The members
 */
const members = async (ctx, request) => {
  const { id } = validate(channelParams, request.params, 'params');
  const list = await ctx.hub().members(id);

  return { members: list };
};

const CONNECTION_ACTIONS = /** @type {const} */ ([
  'connect',
  'disconnect',
  'logout',
]);

/**
 * Builds the handler of a connection action (connect, disconnect, logout).
 *
 * @param {(typeof CONNECTION_ACTIONS)[number]} action - The hub method to call
 * @returns {RouteSpec<MessagingRouteContext>['handler']} The handler
 */
const connectionAction = action => async (ctx, request) => {
  const { id } = validate(channelParams, request.params, 'params');

  if (action !== 'connect') {
    await keepFromTokens(ctx, authOf(request), id);
  }

  const result = await ctx.hub()[action](id);

  await audit(ctx.services, request, {
    action: `messaging.channel.${action}`,
    target: id,
  });

  return result;
};

/**
 * Live operations, which need the leader, where the connections are.
 *
 * @type {RouteSpec<MessagingRouteContext>[]}
 */
export const LIVE_ROUTES = [
  {
    method: 'POST',
    url: '/messaging/channels/:id/test',
    preHandler: requireAdmin(),
    handler: sendTest,
  },
  {
    method: 'POST',
    url: '/messaging/channels/:id/pair',
    preHandler: requireAdmin(),
    sensitive: { lines: ['commands'], action: linksPhone },
    handler: pair,
  },
  {
    method: 'GET',
    url: '/messaging/channels/:id/qr',
    preHandler: requireAdmin(),
    sensitive: { lines: ['commands'], action: readsCode },
    handler: qr,
  },
  {
    method: 'GET',
    url: '/messaging/channels/:id/groups',
    preHandler: requireAdmin(),
    handler: groups,
  },
  {
    method: 'GET',
    url: '/messaging/channels/:id/members',
    preHandler: requireAdmin(),
    handler: members,
  },
  ...CONNECTION_ACTIONS.map(action => ({
    method: /** @type {const} */ ('POST'),
    url: `/messaging/channels/:id/${action}`,
    preHandler: requireAdmin(),
    handler: connectionAction(action),
  })),
];
