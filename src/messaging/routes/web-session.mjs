import { authOf } from '#api/auth/caller.mjs';
import {
  forbidden,
  hasErrorCode,
  unauthenticated,
  VespiaryError,
} from '#core/errors.mjs';

import { WEB_CHANNEL_ID } from '../constants.mjs';
import { canUseWebChat } from '../web-chat.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { Person } from '#services/types.d.ts' */
/** @import { WebPlatform } from '../platforms/web.mjs' */
/** @import { MessagingRouteContext } from '../types.d.ts' */

/**
 * Lets in a dashboard session with a person, and nobody else: the chat is
 * that person's, so a token or the socket, even an admin's, has none.
 *
 * @param {FastifyRequest} request - The request
 * @returns {Promise<void>}
 */
export const requireChatSession = async request => {
  const { auth } = request;

  if (!auth) {
    throw unauthenticated('authentication required');
  }

  if (auth.via !== 'web' || !auth.personId) {
    throw forbidden('the chat is for people signed in to the dashboard');
  }
};

/**
 * The signed-in person as they are now, refused unless they may still talk
 * to the orchestrator from the dashboard. Read on every request: the
 * session's copy may be older than a change of their rights.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<Person>} The person
 */
export const chatPerson = async (ctx, request) => {
  const auth = authOf(request);
  /** @type {Person} */
  let person;

  try {
    person = await ctx.services.people.get(String(auth.personId), {
      idOnly: true,
    });
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      throw forbidden('this person is no longer in People');
    }

    throw error;
  }

  if (!canUseWebChat(person)) {
    throw forbidden(
      `${person.name} may not talk to the orchestrator from the dashboard`
    );
  }

  return person;
};

/**
 * The running dashboard chat, on the leader.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @returns {WebPlatform} Its adapter
 */
export const webPlatform = ctx => {
  const runtime = ctx.hub().runtime(WEB_CHANNEL_ID);

  if (!runtime?.platform) {
    throw new VespiaryError(
      'E_UNAVAILABLE',
      'the dashboard chat is turned off',
      { details: { reason: 'off' } }
    );
  }

  return /** @type {WebPlatform} */ (runtime.platform);
};
