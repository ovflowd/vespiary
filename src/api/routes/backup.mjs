/**
 * Backups and their key. Downloading one and reading the key are for an
 * owner's passkey or an owner's full-access token. Changing the key, taking a
 * backup from outside and restoring one are never for a token.
 */
import { finished } from 'node:stream';

import { z } from 'zod';

import { forbidden, invalid, unavailable } from '#core/errors.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAdmin } from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Readable } from 'node:stream' */
/** @import { SensitiveAction, SensitiveLine } from '#access/sensitive.mjs' */
/** @import { RestoreBy, StoreBackup } from '#services/backup-types.d.ts' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

/** The longest backup that the dashboard takes. */
export const MAX_BACKUP_UPLOAD_BYTES = 4 * 1024 ** 3;

/** Where an upload brings the key it was made with, if with another one. */
export const BACKUP_KEY_HEADER = 'x-vespiary-backup-key';

export const backupListQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z
    .string()
    .regex(/^\d{1,16}:[a-z0-9-]{1,101}$/i)
    .optional(),
});

export const backupIdParams = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,100}$/i, 'not the id of a backup'),
});

export const offerBody = z.strictObject({
  key: z.string().max(200).optional(),
});

export const restoreBody = z.strictObject({
  key: z.string().max(200).optional(),
  keepCredentials: z
    .string()
    .regex(/^[0-9a-f]{64}$/, 'not the digest of a list of credentials')
    .optional(),
});

/**
 * @param {SensitiveLine} line - The line of the list
 * @param {string} sentence - What would happen
 * @returns {NonNullable<RouteSpec['sensitive']>} The route's passkey check
 */
const asks = (line, sentence) => ({
  lines: [line],
  /** @returns {SensitiveAction} The action */
  action: () => ({ line, sentence }),
});

/**
 * Only a session of the dashboard: not the server's command, which restores
 * with `vespiary restore` on a stopped node.
 *
 * @returns {(request: FastifyRequest) => Promise<void>} The guard
 */
const inPerson = () => {
  const admin = requireAdmin();

  return async request => {
    await admin(request);

    if (request.auth?.via !== 'web') {
      throw forbidden(
        'only an owner signed in to the dashboard can do this; on the server, use vespiary restore'
      );
    }
  };
};

/**
 * The name a browser saves a backup as: the node and the day.
 *
 * @param {RouteContext} ctx - The route context
 * @param {number} at - When it was made
 * @returns {string} e.g. `vespiary-main-2026-12-18.vbak`
 */
const fileName = (ctx, at) => {
  const day = new Date(at).toISOString().slice(0, 10);
  const node = ctx.config.cluster.nodeName.replaceAll(/[^\w.-]/g, '_');

  return `vespiary-${node}-${day}.vbak`;
};

/**
 * Audits a download and sends it, with its SHA-256 in `x-vespiary-sha256`.
 *
 * @param {RouteContext} ctx - The route context
 * @param {{ request: FastifyRequest, reply: FastifyReply }} http - The request
 * and its reply
 * @param {StoreBackup & { at: number, target: string }} backup - The open file
 * @returns {Promise<FastifyReply>} The reply
 */
const send = async (ctx, { request, reply }, backup) => {
  try {
    await audit(ctx.services, request, {
      action: 'store.backup',
      target: backup.target,
      data: { size: backup.size, sha256: backup.sha256 },
    });
  } catch (error) {
    await backup.handle.close();

    throw error;
  }

  reply.header(
    'content-disposition',
    `attachment; filename="${fileName(ctx, backup.at)}"`
  );
  reply.header('content-length', String(backup.size));
  reply.header('x-vespiary-sha256', backup.sha256);
  reply.header('x-content-type-options', 'nosniff');
  reply.header('cache-control', 'no-store');
  reply.type('application/octet-stream');

  const stream = backup.handle.createReadStream({ start: 0 });

  // The stream closes the handle once read or destroyed. A client gone
  // before it was read, or a send that fails before it starts, leaves it
  // unread: the response closing destroys it then.
  finished(reply.raw, () => stream.destroy());

  return reply.send(stream);
};

/**
 * A new backup of this node's store, which is not kept.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<FastifyReply>} The copy
 */
const sendCopy = async (ctx, request, reply) => {
  const backup = await ctx.services.backup.create();

  return send(
    ctx,
    { request, reply },
    {
      ...backup,
      at: ctx.clock.now(),
      target: ctx.nodeId,
    }
  );
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<FastifyReply>} A kept backup
 */
const sendKept = async (ctx, request, reply) => {
  const { id } = validate(backupIdParams, request.params, 'params');
  const { entry, ...backup } = await ctx.services.backup.read(id);

  return send(ctx, { request, reply }, { ...backup, at: entry.at, target: id });
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} A page of the kept backups
 */
const list = async (ctx, request) =>
  ctx.services.backup.list(
    validate(backupListQuery, request.query, 'backup query')
  );

/**
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<unknown>} The last backup, the key without its bytes and
 * the last restore
 */
const status = ctx => ctx.services.backup.status();

/**
 * Makes a backup now and keeps it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} It
 */
const make = async (ctx, request, reply) => {
  const backup = await ctx.services.backup.add();
  await audit(ctx.services, request, {
    action: 'store.backup.create',
    target: backup.id,
    data: { size: backup.size },
  });
  reply.code(201);

  return { backup };
};

/**
 * Takes a backup from outside, verified whole before it is kept.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} It
 */
const upload = async (ctx, request, reply) => {
  // Only `application/octet-stream` is read in this scope.
  const source = /** @type {Readable | undefined} */ (request.body);

  if (
    !source ||
    Number(request.headers['content-length']) > MAX_BACKUP_UPLOAD_BYTES
  ) {
    throw invalid(
      `send a backup of at most ${MAX_BACKUP_UPLOAD_BYTES} bytes as the body`
    );
  }

  const key = request.headers[BACKUP_KEY_HEADER];
  const { sessionKey } = authOf(request);
  const length = Number(request.headers['content-length']);
  const { sha256, ...backup } = await ctx.services.backup.upload(source, {
    maxBytes: MAX_BACKUP_UPLOAD_BYTES,
    ...(sessionKey && { sessionKey }),
    ...(length >= 0 && { size: length }),
    ...(typeof key === 'string' && { key }),
  });
  await audit(ctx.services, request, {
    action: 'store.backup.upload',
    target: backup.id,
    data: { size: backup.size, sha256 },
  });
  reply.code(201);

  return { backup, sha256 };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The key, to save
 */
const showKey = async (ctx, request, reply) => {
  const shown = await ctx.services.backup.showKey();
  await audit(ctx.services, request, {
    action: 'store.backup-key.show',
    target: shown.id,
    data: {},
  });
  reply.header('cache-control', 'no-store');

  return shown;
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The new key's id
 */
const changeKey = async (ctx, request) => {
  const made = await ctx.services.backup.changeKey();
  await audit(ctx.services, request, {
    action: 'store.backup-key.change',
    target: made.id,
    data: {},
  });

  return made;
};

/**
 * @param {FastifyRequest} request - The request
 * @returns {{ by: RestoreBy, sessionKey?: string }} Who asks
 */
const asker = request => {
  const { actor, personId, sessionKey } = authOf(request);

  return {
    by: { actor, personId: personId ?? null },
    ...(sessionKey && { sessionKey }),
  };
};

/**
 * The credentials of an upload that the one who sent it may keep, where this
 * installation is empty.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The list, or that nothing is asked
 */
const offerCredentials = async (ctx, request, reply) => {
  const { id } = validate(backupIdParams, request.params, 'params');
  const { key } = validate(offerBody, request.body ?? {}, 'restore');
  const found = await ctx.services.backup.offerCredentials({
    id,
    ...(key && { key }),
    ...asker(request),
  });
  reply.header('cache-control', 'no-store');

  return found
    ? {
        ask: true,
        list: found.list,
        credentials: found.credentials.map(({ what, name, to }) => ({
          what,
          name,
          to,
        })),
        people: found.people,
      }
    : { ask: false };
};

/**
 * Notes a restore, answers, and starts the daemon again to apply it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} What waits
 */
const restore = async (ctx, request, reply) => {
  const { restart } = ctx;
  const { id } = validate(backupIdParams, request.params, 'params');
  const { key, keepCredentials } = validate(
    restoreBody,
    request.body ?? {},
    'restore'
  );

  if (!restart) {
    throw unavailable(
      'this Vespiary cannot start itself again: stop it and run vespiary restore'
    );
  }

  const waits = await ctx.services.backup.requestRestore({
    id,
    ...(key && { key }),
    ...(keepCredentials && { keepCredentials }),
    ...asker(request),
  });
  await audit(ctx.services, request, {
    action: 'store.restore.request',
    target: id,
    data: {
      sha256: waits.sha256,
      ...(keepCredentials && { keepFromBackup: true }),
    },
  });
  // Once the answer is out: the daemon stops. Also when the browser left while
  // the file was verified, which `close` would have told already.
  finished(reply.raw, () => void restart());
  reply.code(202);

  return waits;
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/backup',
    preHandler: requireAdmin(),
    sensitive: asks('backups', 'Download a backup with all data'),
    handler: sendCopy,
  },
  {
    method: 'GET',
    url: '/backups',
    preHandler: requireAdmin(),
    handler: list,
  },
  {
    method: 'GET',
    url: '/backups/status',
    preHandler: requireAdmin(),
    handler: status,
  },
  {
    method: 'POST',
    url: '/backups',
    preHandler: requireAdmin(),
    handler: make,
  },
  {
    method: 'GET',
    url: '/backups/:id/file',
    preHandler: requireAdmin(),
    sensitive: asks('backups', 'Download a backup with all data'),
    handler: sendKept,
  },
  {
    method: 'POST',
    url: '/backups/key/show',
    preHandler: requireAdmin(),
    sensitive: asks('backups', 'Show the key that opens every backup'),
    handler: showKey,
  },
  {
    method: 'POST',
    url: '/backups/key/change',
    preHandler: requireAdmin(),
    sensitive: asks('restores', 'Change the backup key'),
    handler: changeKey,
  },
  {
    method: 'POST',
    url: '/backups/:id/restore/credentials',
    // Part of a restore, which replaces people and their rights.
    noToken: true,
    preHandler: inPerson(),
    sensitive: asks(
      'restores',
      'Read which credentials of this backup a restore could keep'
    ),
    handler: offerCredentials,
  },
  {
    method: 'POST',
    url: '/backups/:id/restore',
    // A restore replaces people and their rights.
    noToken: true,
    preHandler: inPerson(),
    sensitive: asks(
      'restores',
      'Restart Vespiary and replace its database with this backup'
    ),
    handler: restore,
  },
];

/** @type {RouteSpec} */
const UPLOAD = {
  method: 'POST',
  url: '/backups/upload',
  noToken: true,
  preHandler: inPerson(),
  sensitive: asks('restores', 'Upload a backup to restore'),
  handler: upload,
};

/**
 * The store's backups. An upload is read as it arrives, in a scope of its own.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerBackupRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
  await app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      'application/octet-stream',
      (_request, payload, done) => done(null, payload)
    );
    mountRoutes(scope, ctx, [UPLOAD]);
  });
};
