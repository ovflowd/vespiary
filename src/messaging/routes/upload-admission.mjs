import { conflict, forbidden, invalid } from '#core/errors.mjs';

import { WEB_PENDING_UPLOADS } from '../constants.mjs';
import { isTrusted } from '../model.mjs';
import { chatPerson, requireChatSession, webPlatform } from './web-session.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { Person } from '#services/types.d.ts' */
/** @import { MessagingRouteContext } from '../types.d.ts' */

export const FILES_REFUSED =
  'only owners, approvers and people whose group may approve can send files';

/** Uploads being read now, per person; the store counts only stored ones. */
const inFlight = new Map();

/** Who sends each upload being read, as `preParsing` found them. */
export const uploaders = new WeakMap();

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
export const releaseUploadSlot = async request => {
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
export const admitUpload = async (ctx, request) => {
  await requireChatSession(request);

  const person = await chatPerson(ctx, request);

  webPlatform(ctx);

  if (!isTrusted(person)) {
    throw forbidden(FILES_REFUSED);
  }

  await checkUploadSize(ctx, request);
  await holdUploadSlot(ctx, request, person);
};
