import { HOUR_MS } from '#core/constants.mjs';
import { notFound } from '#core/errors.mjs';

import { audit } from '../audit.mjs';
import { validate } from '../validation.mjs';
import { dashboardBaseUrl } from './relying-party.mjs';
import { inviteBody, inviteParams } from './schemas.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { AuthContext } from './types.d.ts' */

/**
 * Lists the open invites.
 *
 * @param {AuthContext} ctx - The auth route context
 * @returns {Promise<{ invites: unknown[] }>} The invites
 */
export const listInvites = async ctx => {
  const invites = await ctx.services.webSessions.listInvites();

  return { invites };
};

/**
 * Revokes an open invite.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ id: string, revoked: true }>} The revoked invite
 */
export const revokeInvite = async (ctx, request) => {
  const { id } = validate(inviteParams, request.params, 'params');
  const removed = await ctx.services.webSessions.revokeInvite(id);

  if (!removed) {
    throw notFound(`no open invite ${id}`);
  }

  await audit(ctx.services, request, {
    action: 'auth.invite.revoke',
    target: id,
    data: { person: removed.person?.name, personId: removed.person?.id },
  });

  return { id, revoked: true };
};

/**
 * Creates an invite link that registers a passkey for a person, adding the
 * person first when they are new.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<Record<string, unknown>>} The invite and its URL (201)
 */
export const createInvite = async (ctx, request, reply) => {
  const body = validate(inviteBody, request.body, 'body');
  const invite = await ctx.services.webSessions.inviteFor({
    person: body.person,
    label: body.label,
    ttlMs: body.ttlHours * HOUR_MS,
  });
  const instance = await ctx.services.settings.get('instance');
  const dashboard = await ctx.dashboardSettings();
  const base = dashboardBaseUrl(request, {
    publicUrl: instance.publicUrl,
    origins: dashboard.origins,
    port: ctx.config.listen.port,
  });

  if (invite.created) {
    await audit(ctx.services, request, {
      action: 'person.create',
      target: invite.person.id,
      data: body.person,
    });
  }

  await audit(ctx.services, request, {
    action: 'auth.invite.create',
    target: invite.person.id,
    data: {
      person: invite.person.name,
      idHash: invite.idHash,
      label: invite.label,
      ttlHours: body.ttlHours,
    },
  });

  reply.header('cache-control', 'no-store');
  reply.status(201);

  return { ...invite, url: `${base}/#/invite/${invite.code}` };
};
