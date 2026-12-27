import { roleWords } from '#access/sensitive.mjs';
import { HOUR_MS } from '#core/constants.mjs';
import { forbidden, notFound } from '#core/errors.mjs';

import { audit } from '../audit.mjs';
import { validate } from '../validation.mjs';
import { authOf } from './caller.mjs';
import { giverOf } from './passkeys.mjs';
import { dashboardBaseUrl } from './relying-party.mjs';
import { inviteBody, inviteParams } from './schemas.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { AuthContext } from './types.d.ts' */
/** @import { z } from 'zod' */

/** What somebody who is no owner may invite a new person as. */
const INVITABLE = new Set(['observer', 'member']);

/**
 * A link for somebody who exists is a way to sign in as them, so it is an
 * owner's to make. Whoever else manages people adds new ones, as read or
 * triage.
 *
 * @param {ReturnType<typeof authOf>} auth - The caller
 * @param {z.output<typeof inviteBody>['person']} person - Whom it is for
 * @returns {void}
 */
const assertMayInvite = (auth, person) => {
  if (auth.role === 'admin') {
    return;
  }

  if (
    typeof person === 'string' ||
    !(person.roles ?? []).every(role => INVITABLE.has(role))
  ) {
    throw forbidden(
      'only an owner may invite somebody who exists, or as more than a member'
    );
  }
};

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
 * A sign-in link for a person, who may be new.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction>} The action
 */
export const invites = async (ctx, request) => {
  const { person } = validate(inviteBody, request.body, 'body');

  assertMayInvite(authOf(request), person);

  if (typeof person === 'string') {
    const found = await ctx.services.people.get(person);

    return {
      line: 'waysIn',
      sentence: `Make a sign-in link for ${found.name}`,
    };
  }

  return {
    line: 'waysIn',
    // A member unless given, as `inviteFor` adds them.
    sentence: `Add ${person.name} as ${roleWords(person.roles ?? ['member'])} and make a sign-in link for them`,
  };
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

  assertMayInvite(authOf(request), body.person);

  const invite = await ctx.services.webSessions.inviteFor({
    person: body.person,
    label: body.label,
    ttlMs: body.ttlHours * HOUR_MS,
    by: giverOf(authOf(request)),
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
