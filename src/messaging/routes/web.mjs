import { validate } from '#api/helpers.mjs';
import { forbidden, invalid, VespiaryError } from '#core/errors.mjs';

import { assertInGroup } from '#api/auth/guard.mjs';
import { authOf, validate } from '#api/helpers.mjs';
import {
  conflict,
  forbidden,
  hasErrorCode,
  invalid,
  notFound,
  VespiaryError,
} from '#core/errors.mjs';

import { discardFile, storeAttachment } from '../attachments.mjs';
import { chatWait } from '../chat-wait.mjs';
import { commandsFor } from '../commands.mjs';
import { WEB_CHANNEL_ID, WEB_MESSAGES_PER_HOUR } from '../constants.mjs';
import { notifyMentions } from '../mentions.mjs';
import { isTrusted } from '../model.mjs';
import { inboundOf } from '../web-chat.mjs';
import { webMessageBody, webMessagesQuery, webReadBody } from './schemas.mjs';
import { FILES_REFUSED } from './upload-admission.mjs';
import { chatPerson, requireChatSession, webPlatform } from './web-session.mjs';
import { deleteUpload, getUpload } from './web-uploads.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { Person } from '#services/types.d.ts' */
/** @import { MessagingRouteContext } from '../types.d.ts' */

/** Images a browser may show from the chat; anything else is a download. */
const INLINE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

/** The largest body the upload route reads, whatever the settings say. */
const UPLOAD_HARD_LIMIT = 1024 * 1024 * 1024;

const FILES_REFUSED =
  'only owners, approvers and people whose group may approve can send files';

/** Uploads being read now, per person; the store counts only stored ones. */
const inFlight = new Map();

/** Who sends each upload being read, as `preParsing` found them. */
const uploaders = new WeakMap();

/**
 * Lets in a dashboard session with a person, and nobody else: the chat is
 * that person's, so a token or the socket, even an admin's, has none.
 *
 * @param {FastifyRequest} request - The request
 * @returns {Promise<void>}
 */
const requireChatSession = async request => {
  const auth = authOf(request);

  if (auth.via !== 'web' || !auth.personId) {
    throw forbidden('the chat is for people signed in to the dashboard');
  }

  assertInGroup(auth);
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
const chatPerson = async (ctx, request) => {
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
const webPlatform = ctx => {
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

/**
 * An upload as the panel sees it: never where it is stored.
 *
 * @param {WebChatUpload} upload - The upload
 * @returns {{ id: string, kind: string, name: string, mime: string, size: number }}
 * Its public fields
 */
const uploadView = upload => ({
  id: upload.id,
  kind: upload.kind,
  name: upload.original,
  mime: upload.mime,
  size: upload.size,
});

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

  const messages = await ctx.services.webChat.list(person.id, {
    ...query,
    view: 'conversation',
  });
  const read = await ctx.services.webChat.readState(person.id, 'conversation');

  const waiting = await chatWait(ctx, person);

  return { messages, ...read, waiting };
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
  const { messageId } = validate(webReadBody, request.body, 'body');
  const person = await chatPerson(ctx, request);

  const platform = webPlatform(ctx);

  await ctx.services.webChat.markRead(person.id, messageId);
  platform.announce(person.id);

  return ctx.services.webChat.readState(person.id, 'conversation');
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

export { registerWebUploadRoute } from './web-uploads.mjs';
