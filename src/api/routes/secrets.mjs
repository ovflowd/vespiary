import { z } from 'zod';

import { assertTokenKeepsChat } from '#access/no-token.mjs';
import { quoted } from '#access/sensitive.mjs';
import { secretRef } from '#services/secrets.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAdmin } from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { idParams, validate } from '../validation.mjs';

/** The records whose secret signs in or signs as somebody. */
const GIT_OWNERS = new Set(['git_accounts', 'git_profiles']);

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const createBody = z.strictObject({
  kind: z.string().min(1).max(64).optional(),
  label: z.string().max(200).optional(),
  value: z.string().min(1),
});

export const rotateBody = z.strictObject({ value: z.string().min(1) });

/**
 * Lists secrets (metadata only).
 *
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<{ secrets: unknown[] }>} The secrets' metadata
 */
const listSecrets = async ctx => {
  const secrets = await ctx.services.secrets.list();

  return { secrets };
};

/**
 * Reads one secret's metadata.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The metadata and fingerprint
 */
const getSecret = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  return ctx.services.secrets.get(id);
};

/**
 * Storing a secret, which commands and connections then use.
 *
 * @param {RouteContext} _ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction} The action
 */
const stores = (_ctx, request) => {
  const { label, kind } = validate(createBody, request.body, 'body');

  return {
    line: 'commands',
    sentence: `Store the secret ${quoted(label ?? kind ?? 'without a name')}`,
  };
};

/**
 * Replacing a secret's value.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction>} The action
 */
const rotates = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const secret = await ctx.services.secrets.get(id);
  const users = await ctx.services.secrets.usersOf(id);
  // A Git account's token or a signing key speaks in somebody's name.
  const speaks = users.some(({ table }) => GIT_OWNERS.has(table));

  return {
    line: speaks ? 'waysIn' : 'commands',
    sentence: `Replace the secret ${quoted(secret.label || id)}`,
  };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction | null>} Removing a Git account's token or
 * a signing key, which only its person or an owner may; nothing for another
 */
const removes = async (ctx, request) => {
  const action = await rotates(ctx, request);

  return action.line === 'waysIn'
    ? { ...action, sentence: action.sentence.replace('Replace', 'Delete') }
    : null;
};

/**
 * Encrypts and stores a secret (admin only), answering with its metadata only.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The metadata (201)
 */
const createSecret = async (ctx, request, reply) => {
  const body = validate(createBody, request.body, 'body');
  const meta = await ctx.services.secrets.create(body, 'manual');

  await audit(ctx.services, request, {
    action: 'secret.create',
    target: meta.id,
    data: { kind: meta.kind, label: meta.label },
  });

  reply.status(201);

  return meta;
};

/**
 * A chat channel's secret is part of the channel: no token changes or removes
 * it (`assertTokenKeepsChat`).
 *
 * @param {RouteContext} ctx - The route context
 * @param {ReturnType<typeof authOf>} auth - The caller
 * @param {string} id - The secret
 * @returns {Promise<void>}
 */
const assertTokenKeepsBot = async (ctx, auth, id) => {
  const { channels } = await ctx.services.settings.get('messaging');
  const ref = secretRef(id);

  if (channels.some(channel => Object.values(channel.secrets).includes(ref))) {
    assertTokenKeepsChat(auth);
  }
};

/**
 * Replaces a secret's value.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The metadata
 */
const rotateSecret = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const { value } = validate(rotateBody, request.body, 'body');
  await ctx.services.secrets.assertNotPersonal(id);
  await assertTokenKeepsBot(ctx, authOf(request), id);
  const meta = await ctx.services.secrets.update(id, value);

  await audit(ctx.services, request, { action: 'secret.rotate', target: id });

  return meta;
};

/**
 * Deletes a secret (admin only) and audits it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const deleteSecret = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');

  await ctx.services.secrets.assertNotPersonal(id);
  await assertTokenKeepsBot(ctx, authOf(request), id);
  await ctx.services.secrets.remove(id);
  await audit(ctx.services, request, { action: 'secret.delete', target: id });

  reply.status(204);
};

const admin = requireAdmin();

/** @type {RouteSpec[]} */
const ROUTES = [
  { method: 'GET', url: '/secrets', preHandler: admin, handler: listSecrets },
  { method: 'GET', url: '/secrets/:id', preHandler: admin, handler: getSecret },
  {
    method: 'POST',
    url: '/secrets',
    preHandler: admin,
    sensitive: { lines: ['commands'], action: stores },
    handler: createSecret,
  },
  {
    method: 'PUT',
    url: '/secrets/:id',
    preHandler: admin,
    sensitive: { lines: ['commands', 'waysIn'], action: rotates },
    handler: rotateSecret,
  },
  {
    method: 'DELETE',
    url: '/secrets/:id',
    preHandler: admin,
    sensitive: { lines: ['waysIn'], action: removes },
    handler: deleteSecret,
  },
];

/**
 * Secrets, for admins. Responses carry metadata and a fingerprint only,
 * never plaintext.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerSecretRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
