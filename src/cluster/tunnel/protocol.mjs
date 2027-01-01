import { z } from 'zod';

import { MAX_TAIL_LINES } from '#api/constants.mjs';
import { NODE_CAPABILITIES } from '#config/constants.mjs';
import { knownErrorCode, VespiaryError } from '#core/errors.mjs';
import { parseJsonOrNull } from '#core/text.mjs';
import { passSchema, reportSchema } from '#janitor/schemas.mjs';
import {
  MODEL_OP_PARAMS,
  MODEL_OP_RESULTS,
  MODEL_OPS,
} from '#providers/local/protocol.mjs';
import {
  LOGIN_OP_PARAMS,
  LOGIN_OP_RESULTS,
  LOGIN_OPS,
} from '#providers/login-protocol.mjs';
import {
  CI_OP_PARAMS,
  CI_OP_RESULTS,
  CI_OPS,
} from '#runners/github/protocol.mjs';
import { PROJECT_NAME } from '#services/projects.mjs';

import { TUNNEL_LOG_BYTES } from '../constants.mjs';
import {
  FILE_OP_PARAMS,
  FILE_OP_RESULTS,
  FILE_OPS,
} from '../files/protocol.mjs';

/**
 * The satellite API calls a node may make over its tunnel: the same routes it
 * calls over HTTPS, and nothing else. The tunnel is no generic proxy, so a
 * node token can reach exactly what it reaches today.
 */
const TUNNEL_REQUESTS = Object.freeze({
  GET: ['/cluster/info', '/cluster/leased'],
  POST: [
    '/cluster/join',
    '/cluster/node',
    '/cluster/lease',
    '/cluster/heartbeat',
    '/cluster/waits',
    '/cluster/running',
    '/cluster/complete',
    '/cluster/fail',
    '/cluster/usage',
    '/cluster/samples',
    '/cluster/records',
    '/cluster/copy',
    '/cluster/updates',
    '/cluster/git/grant',
    '/cluster/git/release',
  ],
});

/**
 * What every node with a tunnel answers, from the first release that had
 * one. A node announces anything newer in its hello (`ops`), and the primary
 * never sends an op a node did not announce: an older node closes its tunnel
 * on an op it does not know.
 */
export const BASE_TUNNEL_OPS = /** @type {const} */ ([
  'health',
  'status',
  'logs',
  ...FILE_OPS,
]);

/**
 * What the primary may ask a node. Every op is safe to send twice: the reads
 * change nothing, a file chunk is written at its own offset, a node answers
 * a resent commit, janitor run, slot observation or slot start with the
 * first one's result, stopping a stopped unit changes nothing, a resent model
 * pull gets the running one, removing a removed model says so, and a resent
 * step of a sign-in gets the sign-in as it is.
 */
export const TUNNEL_OPS = /** @type {const} */ ([
  ...BASE_TUNNEL_OPS,
  'janitor.report',
  'janitor.run',
  ...CI_OPS,
  ...MODEL_OPS,
  ...LOGIN_OPS,
  'git.saved',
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
    // What the node answers beyond `BASE_TUNNEL_OPS`, sent only to a primary
    // that serves `TUNNEL_OPS_FEATURE`: an older one refuses the field.
    // Anything this primary does not know is dropped, never refused, so a
    // newer node's longer list still opens its tunnel; the frame's size
    // bounds the list.
    ops: z
      .array(z.unknown())
      .transform(names => TUNNEL_OPS.filter(op => names.includes(op)))
      .optional(),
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
      kind: z.enum(['output', 'log', 'setup']),
      before: z.number().int().positive().optional(),
      tail: z.number().int().min(0).max(MAX_TAIL_LINES).optional(),
      follow: z.boolean().optional(),
      final: z.boolean().optional(),
      offset: z.number().int().min(0).optional(),
    })
    .refine(
      params => params.tail === undefined || params.offset === undefined,
      'pass tail or offset, not both'
    ),
  ...FILE_OP_PARAMS,
  'janitor.report': z.strictObject({}),
  'janitor.run': passSchema.extend({ runId: z.string().min(8).max(100) }),
  ...CI_OP_PARAMS,
  ...MODEL_OP_PARAMS,
  ...LOGIN_OP_PARAMS,
  'git.saved': z.strictObject({
    jobId,
    project: z.string().regex(PROJECT_NAME),
    source: z.string().min(1).max(8192),
    branch: z.string().regex(/^[\w./-]{1,256}$/),
    commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    identity: z.string().regex(/^[a-f0-9]{64}$/),
    // Also what the clone's remote branches hold.
    whole: z.boolean(),
    // -1 ends a transfer, -2 says that the commit is published.
    offset: z
      .number()
      .int()
      .min(-2)
      .max(2 ** 31),
  }),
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
    next: z.number().int().nonnegative().optional(),
    offset: z.number().int().min(0).optional(),
  }),
  ...FILE_OP_RESULTS,
  'janitor.report': z.strictObject({ report: reportSchema.nullable() }),
  'janitor.run': z.strictObject({ report: reportSchema }),
  ...CI_OP_RESULTS,
  ...MODEL_OP_RESULTS,
  ...LOGIN_OP_RESULTS,
  'git.saved': z.strictObject({ data: z.string().max(1398104).base64() }),
});

/**
 * Parses one WebSocket message. Binary frames, broken JSON and anything the
 * schema refuses come back as null, and the caller closes the connection.
 *
 * @template {z.ZodType} S
 * @param {S} schema - The frames expected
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

/**
 * The frame answering a node's API call with what the API said.
 *
 * @param {number} id - The request id
 * @param {{ statusCode: number, body: string }} reply - The API answer
 * @returns {Record<string, unknown>} The response frame
 */
export const apiAnswer = (id, reply) => {
  const payload = parseJsonOrNull(reply.body);

  if (reply.statusCode < 400) {
    return { type: 'response', id, ok: true, result: payload };
  }

  const fallback = {
    code: reply.statusCode >= 500 ? 'E_UNAVAILABLE' : 'E_INVALID',
    message: `primary answered HTTP ${reply.statusCode}`,
  };

  return { type: 'response', id, ok: false, error: payload?.error ?? fallback };
};
