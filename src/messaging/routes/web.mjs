import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import { authOf, validate } from '#api/helpers.mjs';
import {
  conflict,
  forbidden,
  hasErrorCode,
  invalid,
  notFound,
  unauthenticated,
  VespiaryError,
} from '#core/errors.mjs';

import { discardFile, storeAttachment } from '../attachments.mjs';
import { chatWait } from '../chat-wait.mjs';
import { commandsFor } from '../commands.mjs';
import {
  WEB_CHANNEL_ID,
  WEB_MESSAGES_PER_HOUR,
  WEB_PENDING_UPLOADS,
} from '../constants.mjs';
import { notifyMentions } from '../mentions.mjs';
import { isTrusted } from '../model.mjs';
import { canUseWebChat, inboundOf, webUploadDir } from '../web-chat.mjs';
import {
  webMessageBody,
  webMessagesQuery,
  webReadBody,
  webUploadParams,
} from './schemas.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { Person, WebChatUpload } from '#services/types.d.ts' */
/** @import { WebPlatform } from '../platforms/web.mjs' */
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

const FILES_REFUSED = 'only owners and approvers can send files';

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
 * Sends one of the person's uploads. Only detected raster images are shown
 * inline, and even those may run nothing: the answer carries a sandbox
 * policy of its own.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<FastifyReply>} The file
 */
const getUpload = async (ctx, request, reply) => {
  const { id } = validate(webUploadParams, request.params, 'params');
  const person = await chatPerson(ctx, request);

  webPlatform(ctx);

  const upload = await ctx.services.webChat.upload(person.id, id);
  const missing = notFound(`upload ${id} not found`);

  if (!upload) {
    throw missing;
  }

  let file;
  try {
    file = await open(
      upload.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    const info = await file.stat();
    if (!info.isFile()) {
      throw missing;
    }
  } catch {
    await file?.close();
    throw missing;
  }

  const inline = INLINE_TYPES.has(upload.mime);
  const name = upload.original || upload.id;
  const ascii = name.replaceAll(/[^\w.() -]/g, '_');

  reply.header(
    'content-disposition',
    `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
  );
  reply.header('x-content-type-options', 'nosniff');
  reply.header('cache-control', 'private, no-store');
  reply.header('cross-origin-resource-policy', 'same-origin');
  reply.header('content-security-policy', "sandbox; default-src 'none'");
  reply.type(inline ? upload.mime : 'application/octet-stream');

  return reply.send(file.createReadStream());
};

/**
 * The browser's file name, which it percent-encodes: headers carry Latin-1
 * only.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string | null} The name, or null when there is none
 */
const fileNameOf = request => {
  const header = request.headers['x-file-name'];

  if (typeof header !== 'string' || !header) {
    return null;
  }

  try {
    return decodeURIComponent(header);
  } catch {
    throw invalid('X-File-Name must be percent-encoded');
  }
};

/**
 * Stores a file the person attaches, before they send their message. Its type
 * is detected from its content, never from its name or what the browser
 * said, and checked against the accepted attachment types. Who sends it was
 * checked before the body was read.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<object>} The upload (201)
 */
const putUpload = async (ctx, request, reply) => {
  const person = /** @type {Person} */ (uploaders.get(request));

  if (!Buffer.isBuffer(request.body)) {
    throw invalid('send the file as application/octet-stream');
  }

  const body = request.body;
  const settings = ctx.hub().messagingSettings().attachments;
  const stored = await storeAttachment(
    {
      kind: 'file',
      mime: null,
      size: body.length,
      name: fileNameOf(request),
      /**
       * The body, read already.
       *
       * @returns {Promise<Buffer>} The file
       */
      download: async () => body,
    },
    {
      maxBytes: settings.maxBytes,
      types: settings.types,
      dir: webUploadDir(ctx.paths),
      at: ctx.clock.now(),
    }
  );

  if (!stored.ok) {
    throw invalid(stored.reason);
  }

  const { file } = stored;
  const upload = await ctx.services.webChat.addUpload({
    personId: person.id,
    kind: INLINE_TYPES.has(file.mime) ? 'image' : 'file',
    path: file.path,
    mime: file.mime,
    size: file.size,
    original: file.original,
  });

  reply.status(201);

  return uploadView(upload);
};

/**
 * Deletes an upload the person took off before sending it.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>} Nothing (204)
 */
const deleteUpload = async (ctx, request, reply) => {
  const { id } = validate(webUploadParams, request.params, 'params');
  const person = await chatPerson(ctx, request);

  webPlatform(ctx);

  const path = await ctx.services.webChat.removeUpload(person.id, id);

  if (!path) {
    throw notFound(`upload ${id} not found or sent already`);
  }

  await discardFile(path);
  reply.status(204);
};

/**
 * Refuses a body larger than the attachment limit before reading it, and one
 * that does not say its size.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<void>}
 */
const checkUploadSize = async (ctx, request) => {
  const length = Number(request.headers['content-length']);
  const messaging = await ctx.services.settings.get('messaging');

  if (!Number.isFinite(length)) {
    throw invalid('send the file with a Content-Length');
  }

  if (length > messaging.attachments.maxBytes) {
    throw invalid(
      `larger than ${messaging.attachments.maxBytes} bytes, the attachment limit`
    );
  }
};

/**
 * Counts an upload against the person's waiting files while its body is
 * read, so uploads sent at once cannot all pass the check.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @param {Person} person - The uploader
 * @returns {Promise<void>}
 */
const holdUploadSlot = async (ctx, request, person) => {
  const stored = await ctx.services.webChat.pendingUploads(person.id);
  const reading = inFlight.get(person.id) ?? 0;

  if (stored + reading >= WEB_PENDING_UPLOADS) {
    throw conflict('too many files waiting to be sent; remove some first');
  }

  inFlight.set(person.id, reading + 1);
  uploaders.set(request, person);
};

/**
 * Gives back the slot an upload held, once its answer is sent or it was
 * aborted; only once.
 *
 * @param {FastifyRequest} request - The request
 * @returns {Promise<void>}
 */
const releaseUploadSlot = async request => {
  const person = uploaders.get(request);

  if (!person) {
    return;
  }

  uploaders.delete(request);

  const left = (inFlight.get(person.id) ?? 1) - 1;

  if (left > 0) {
    inFlight.set(person.id, left);
  } else {
    inFlight.delete(person.id);
  }
};

/**
 * Everything checked before an upload's body is read: a dashboard session,
 * the person's rights, the chat running, the size, and their waiting files.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<void>}
 */
const admitUpload = async (ctx, request) => {
  await requireChatSession(request);

  const person = await chatPerson(ctx, request);

  webPlatform(ctx);

  if (!isTrusted(person)) {
    throw forbidden(FILES_REFUSED);
  }

  await checkUploadSize(ctx, request);
  await holdUploadSlot(ctx, request, person);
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

/**
 * Mounts the upload route in its own scope, the only place in messaging that
 * reads a raw `application/octet-stream` body. Who may upload, the size and
 * the waiting files are checked before the body is read.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {MessagingRouteContext} ctx - Route context
 * @returns {Promise<void>}
 */
export const registerWebUploadRoute = async (app, ctx) => {
  await app.register(async scope => {
    scope.addContentTypeParser(
      'application/octet-stream',
      { parseAs: 'buffer', bodyLimit: UPLOAD_HARD_LIMIT },
      (_request, body, done) => done(null, body)
    );
    scope.route({
      method: 'PUT',
      url: '/messaging/web/uploads',
      bodyLimit: UPLOAD_HARD_LIMIT,
      /**
       * Checks the caller and the size before the body is read.
       *
       * @param {FastifyRequest} request - The request
       * @param {FastifyReply} _reply - The reply
       * @param {any} payload - The body stream
       * @returns {Promise<any>} The body stream
       */
      preParsing: async (request, _reply, payload) => {
        await admitUpload(ctx, request);

        return payload;
      },
      onResponse: releaseUploadSlot,
      onRequestAbort: releaseUploadSlot,
      /**
       * Stores the file.
       *
       * @param {FastifyRequest} request - The request
       * @param {FastifyReply} reply - The reply
       * @returns {Promise<object>} The upload
       */
      handler: (request, reply) => putUpload(ctx, request, reply),
    });
  });
};
