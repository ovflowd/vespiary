import { z } from 'zod';

import { MAX_TAIL_LINES } from '#api/constants.mjs';
import { NODE_CAPABILITIES } from '#config/constants.mjs';
import { knownErrorCode, VespiaryError } from '#core/errors.mjs';

import { TUNNEL_LOG_BYTES } from './constants.mjs';
import {
  FILE_OP_PARAMS,
  FILE_OP_RESULTS,
  FILE_OPS,
} from './files/protocol.mjs';

/**
 * The satellite API calls a node may make over its tunnel: the same routes it
 * calls over HTTPS, and nothing else. The tunnel is no generic proxy, so a
 * node token can reach exactly what it reaches today.
 */
export const TUNNEL_REQUESTS = Object.freeze({
  GET: ['/cluster/info', '/cluster/leased'],
  POST: [
    '/cluster/join',
    '/cluster/node',
    '/cluster/lease',
    '/cluster/heartbeat',
    '/cluster/running',
    '/cluster/complete',
    '/cluster/fail',
    '/cluster/usage',
    '/cluster/samples',
    '/cluster/updates',
    '/cluster/git/grant',
    '/cluster/git/release',
  ],
});

/**
 * What the primary may ask a node. Every op is safe to send twice: the reads
 * change nothing, a file chunk is written at its own offset, and a node
 * answers a resent commit with the first one's result.
 */
export const TUNNEL_OPS = /** @type {const} */ ([
  'health',
  'status',
  'logs',
  ...FILE_OPS,
]);

const frameId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

const errorBody = z.strictObject({
  code: z.string().min(1).max(40),
  message: z.string().max(4000),
  details: z.unknown().optional(),
});

const response = z.discriminatedUnion('ok', [
  z.strictObject({
    type: z.literal('response'),
    id: frameId,
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.strictObject({
    type: z.literal('response'),
    id: frameId,
    ok: z.literal(false),
    error: errorBody,
    // The answer was too large for a frame: the same call over HTTPS gets it,
    // and every tunnelled route is safe to repeat.
    retryHttps: z.boolean().optional(),
  }),
]);

const request = z
  .strictObject({
    type: z.literal('request'),
    id: frameId,
    method: z.enum(['GET', 'POST']),
    path: z.string().min(1).max(100),
    body: z.unknown().optional(),
  })
  .refine(
    frame => TUNNEL_REQUESTS[frame.method].includes(frame.path),
    'not a satellite API call'
  );

/** Frames a node sends to the primary. */
export const nodeFrame = z.union([
  z.strictObject({
    type: z.literal('hello'),
    session: z.string().min(8).max(100),
    version: z.string().min(1).max(64),
  }),
  request,
  response,
]);

/** Frames the primary sends to a node. */
export const primaryFrame = z.union([
  z.strictObject({
    type: z.literal('welcome'),
    nodeId: z.string().min(1).max(64),
    resumed: z.boolean(),
    pingMs: z.number().int().min(1),
  }),
  z.strictObject({
    type: z.literal('call'),
    id: frameId,
    op: z.enum(TUNNEL_OPS),
    params: z.record(z.string(), z.unknown()),
  }),
  response,
]);

const jobId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/, 'not a job id');

/** The parameters of each op, checked on the node before it acts. */
export const OP_PARAMS = Object.freeze({
  health: z.strictObject({}),
  status: z.strictObject({}),
  logs: z
    .strictObject({
      jobId,
      kind: z.enum(['output', 'log']),
      tail: z.number().int().min(0).max(MAX_TAIL_LINES).optional(),
      offset: z.number().int().min(0).optional(),
    })
    .refine(
      params => params.tail === undefined || params.offset === undefined,
      'pass tail or offset, not both'
    ),
  ...FILE_OP_PARAMS,
});

/** What each op answers, checked on the primary before anyone sees it. */
export const OP_RESULTS = Object.freeze({
  health: z.strictObject({
    ok: z.literal(true),
    version: z.string().min(1).max(64),
    uptimeMs: z.number().int().min(0),
    time: z.number().int().min(0),
  }),
  status: z.strictObject({
    nodeId: z.string().min(1).max(64),
    name: z.string().max(64),
    version: z.string().min(1).max(64),
    platform: z.string().min(1).max(32),
    capabilities: z.array(z.enum(NODE_CAPABILITIES)),
    draining: z.boolean(),
    capacity: z.number().int().min(0).nullable(),
    stats: z.record(z.string(), z.unknown()),
    uptimeMs: z.number().int().min(0),
  }),
  logs: z.strictObject({
    text: z.string().max(TUNNEL_LOG_BYTES),
    size: z.number().int().min(0).optional(),
    offset: z.number().int().min(0).optional(),
  }),
  ...FILE_OP_RESULTS,
});

/**
 * Parses one WebSocket message. Binary frames, broken JSON and anything the
 * schema refuses come back as null, and the caller drops the tunnel.
 *
 * @template {z.ZodType} S
 * @param {S} schema - `nodeFrame` or `primaryFrame`
 * @param {unknown} data - The message data
 * @param {boolean} isBinary - Whether it was a binary frame
 * @returns {z.output<S> | null} The frame, or null
 */
export const parseFrame = (schema, data, isBinary) => {
  if (isBinary) {
    return null;
  }

  let value;

  try {
    value = JSON.parse(String(data));
  } catch {
    return null;
  }

  const parsed = schema.safeParse(value);

  return parsed.success ? parsed.data : null;
};

/**
 * An error answer for a frame.
 *
 * @param {number} id - The call or request it answers
 * @param {unknown} error - What was thrown
 * @returns {z.output<typeof response>} The frame
 */
export const errorResponse = (id, error) => {
  const known = error instanceof VespiaryError;

  return {
    type: 'response',
    id,
    ok: false,
    error: known
      ? error.toJSON()
      : { code: 'E_INTERNAL', message: 'the call failed' },
  };
};

/**
 * Rebuilds the error an answer carries, with its own code when it is one
 * Vespiary knows.
 *
 * @param {{ code: string, message: string, details?: unknown }} error - The
 * error body
 * @returns {VespiaryError} The error to throw
 */
export const responseError = error =>
  new VespiaryError(knownErrorCode(error.code) ?? 'E_INTERNAL', error.message, {
    details: error.details,
  });
