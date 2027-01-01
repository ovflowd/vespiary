import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

import { validate } from '#api/validation.mjs';
import { invalid, notFound } from '#core/errors.mjs';
import { uploadName } from '#services/web-chat-uploads.mjs';

import {
  checkAttachment,
  discardFile,
  writeAttachment,
} from '../attachments.mjs';
import { webUploadDir } from '../web-chat.mjs';
import { webUploadParams } from './schemas.mjs';
import {
  admitUpload,
  releaseUploadSlot,
  uploaders,
} from './upload-admission.mjs';
import { chatPerson, webPlatform } from './web-session.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Person, WebChatUpload } from '#services/types.d.ts' */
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
 * Checks the request before reading or deleting a person's upload.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ id: string, person: Person }>} The upload id and caller
 */
const uploadRequest = async (ctx, request) => {
  const { id } = validate(webUploadParams, request.params, 'params');
  const person = await chatPerson(ctx, request);

  webPlatform(ctx);

  return { id, person };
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
export const getUpload = async (ctx, request, reply) => {
  const { id, person } = await uploadRequest(ctx, request);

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
  const dir = webUploadDir(ctx.paths);
  const checked = await checkAttachment(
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
      dir,
      at: ctx.clock.now(),
    }
  );

  if (!checked.ok) {
    throw invalid(checked.reason);
  }

  const { buffer } = checked;
  const name = uploadName(person.id, checked.file.name);
  const file = { ...checked.file, name, path: join(dir, name) };
  const upload = await ctx.services.webChat.addUpload({
    personId: person.id,
    kind: INLINE_TYPES.has(file.mime) ? 'image' : 'file',
    path: file.path,
    mime: file.mime,
    size: file.size,
    original: file.original,
  });

  try {
    await writeAttachment(file, buffer);
  } catch (error) {
    await ctx.services.webChat.removeUpload(person.id, upload.id);
    throw error;
  }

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
export const deleteUpload = async (ctx, request, reply) => {
  const { id, person } = await uploadRequest(ctx, request);

  const path = await ctx.services.webChat.removeUpload(person.id, id);

  if (!path) {
    throw notFound(`upload ${id} not found or sent already`);
  }

  await discardFile(path);
  reply.status(204);
};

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
      // The waiting files are a count of its own, taken before the body is read.
      config: {
        inProgress: {
          /** @returns {number} None, so it is not counted twice */
          weigh: () => 0,
        },
      },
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
