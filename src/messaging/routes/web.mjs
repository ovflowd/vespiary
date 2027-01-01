import { validate } from '#api/validation.mjs';
import { forbidden, invalid, VespiaryError } from '#core/errors.mjs';
import { selectedChat } from '#services/web-chat-conversations.mjs';

import { chatWait } from '../chat-wait.mjs';
import { commandsFor } from '../commands.mjs';
import { WEB_CHANNEL_ID, WEB_MESSAGES_PER_HOUR } from '../constants.mjs';
import { notifyMentions } from '../mentions.mjs';
import { isTrusted } from '../model.mjs';
import { inboundOf } from '../web-chat.mjs';
import {
  webConversationBody,
  webMessageBody,
  webMessagesQuery,
  webReadBody,
} from './schemas.mjs';
import { FILES_REFUSED } from './upload-admission.mjs';
import { chatPerson, requireChatSession, webPlatform } from './web-session.mjs';
import { deleteUpload, getUpload } from './web-uploads.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { Person } from '#services/types.d.ts' */
/** @import { MessagingRouteContext } from '../types.d.ts' */

/**
 * The person's thread after `after`, or its newest page, with how far they
 * read and the answer they still wait for.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<object>} The messages and the read state
 */
const listMessages = async (ctx, request) => {
  const query = validate(webMessagesQuery, request.query, 'query');
  const person = await chatPerson(ctx, request);

  webPlatform(ctx);

  const conversations = await ctx.services.webChat.conversations(person.id);
  const conversationId = selectedChat(conversations, query.conversationId);
  const messages = await ctx.services.webChat.list(person.id, {
    ...query,
    conversationId,
    view: 'conversation',
  });
  const read = await ctx.services.webChat.readState(
    person.id,
    'conversation',
    conversationId
  );

  const waiting = await chatWait(ctx, person, conversationId);

  return { messages, ...read, waiting, conversations, conversationId };
};

/**
 * Takes a slot of the person's hourly message budget.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {Person} person - The sender
 * @returns {void}
 * @throws {VespiaryError} E_RATE_LIMITED, with when to try again
 */
const takeSlot = (ctx, person) => {
  const { limiter } = ctx.hub();
  const key = `${WEB_CHANNEL_ID}:${person.id}`;

  if (limiter.take(key, WEB_MESSAGES_PER_HOUR)) {
    return;
  }

  const retryAt = limiter.nextSlotAt(key, WEB_MESSAGES_PER_HOUR);

  throw new VespiaryError('E_RATE_LIMITED', 'too many messages', {
    details: { retryAt },
  });
};

/**
 * Sends what the person wrote, with their uploads, to the router, as any
 * chat platform does with what arrives. Only the text and the upload ids come
 * from the browser.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<object>} The stored message (201)
 */
const postMessage = async (ctx, request, reply) => {
  const body = validate(webMessageBody, request.body, 'body');
  const text = body.text.trim();

  if (!text && body.uploads.length === 0) {
    throw invalid('write something or attach a file');
  }

  const person = await chatPerson(ctx, request);
  const platform = webPlatform(ctx);

  if (body.uploads.length > 0 && !isTrusted(person)) {
    throw forbidden(FILES_REFUSED);
  }

  takeSlot(ctx, person);

  const { message, uploads } = await ctx.services.webChat.post({
    personId: person.id,
    text,
    conversationId: body.conversationId,
    uploadIds: [...new Set(body.uploads)],
  });

  await notifyMentions(ctx, text, person.id);

  platform.deliver(
    inboundOf({
      person,
      messageId: message.id,
      text,
      uploads,
      at: message.createdAt,
    })
  );
  reply.status(201);

  return { message };
};

/**
 * Records how far the person read, and tells their other tabs.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<object>} The read state afterwards
 */
const markRead = async (ctx, request) => {
  const { messageId, conversationId } = validate(
    webReadBody,
    request.body,
    'body'
  );
  const person = await chatPerson(ctx, request);

  const platform = webPlatform(ctx);

  const selected = await ctx.services.webChat.markRead(
    person.id,
    messageId,
    conversationId
  );
  platform.announce(person.id);

  return ctx.services.webChat.readState(person.id, 'conversation', selected);
};

/**
 * The commands the person may run, for the composer's suggestions.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<object>} The commands
 */
const listCommands = async (ctx, request) => {
  const person = await chatPerson(ctx, request);

  return { commands: commandsFor(person) };
};

/**
 * The dashboard chat: the signed-in person's thread with the orchestrator,
 * and the commands they may run. Leader-only, like the other live routes:
 * the leader holds the channels and the uploaded files.
 *
 * @type {RouteSpec<MessagingRouteContext>[]}
 */
export const WEB_CHAT_ROUTES = [
  {
    method: 'POST',
    url: '/messaging/web/conversations',
    preHandler: requireChatSession,
    /** Edit only the signed-in person’s conversations.
     * @param {MessagingRouteContext} ctx - Services
     * @param {FastifyRequest} request - Edit
     * @returns {Promise<{id:string}>} Chat to show
     */
    handler: async (ctx, request) => {
      const person = await chatPerson(ctx, request);
      const platform = webPlatform(ctx);
      const body = validate(webConversationBody, request.body, 'body');
      const result = await ctx.services.webChat.changeConversation(
        person.id,
        body
      );
      platform.announce(
        person.id,
        undefined,
        body.action === 'create' ? result.id : body.conversationId
      );
      return result;
    },
  },
  {
    method: 'GET',
    url: '/messaging/web/messages',
    preHandler: requireChatSession,
    handler: listMessages,
  },
  {
    method: 'POST',
    url: '/messaging/web/messages',
    preHandler: requireChatSession,
    handler: postMessage,
  },
  {
    method: 'POST',
    url: '/messaging/web/read',
    preHandler: requireChatSession,
    handler: markRead,
  },
  {
    method: 'GET',
    url: '/messaging/web/commands',
    preHandler: requireChatSession,
    handler: listCommands,
  },
  {
    method: 'GET',
    url: '/messaging/web/uploads/:id',
    config: { sessionProof: 'view' },
    preHandler: requireChatSession,
    handler: getUpload,
  },
  {
    method: 'DELETE',
    url: '/messaging/web/uploads/:id',
    preHandler: requireChatSession,
    handler: deleteUpload,
  },
];
