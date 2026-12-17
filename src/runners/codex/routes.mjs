import { z } from 'zod';

import { requireAdmin } from '#api/auth/guard.mjs';
import { MAX_ID_LENGTH } from '#api/constants.mjs';
import { audit, validate } from '#api/helpers.mjs';
import { conflict, invalid } from '#core/errors.mjs';

import {
  checkPairable,
  codexTarget,
  loginView,
  pairInstance,
  startLogin,
} from './access.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { ReconcilerDeps } from '../types.d.ts' */

/** @typedef {ModuleContext & { deps: ReconcilerDeps }} CodexRouteContext */

const poolParams = z.strictObject({
  pool: z.string().min(1).max(MAX_ID_LENGTH),
});
const slotBody = z
  .strictObject({ slot: z.number().int().min(1).optional() })
  .default({});
const slotQuery = z.object({
  slot: z.coerce.number().int().min(1).optional(),
});

/**
 * Refuses what a Codex pool cannot be given or do while its kind is off:
 * adding or starting one. Other kinds pass.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} kind - The pool's kind
 * @param {string} what - What is refused, for the message
 * @returns {Promise<void>}
 */
export const requireCodexEnabled = async (ctx, kind, what) => {
  if (kind !== 'codex') {
    return;
  }

  const settings = await ctx.services.settings.get('runners');

  if (!settings.codex.enabled) {
    throw conflict(
      `${what}: Codex runners are experimental and off (vespiary config set runners.codex.enabled true; docs/runners.md)`
    );
  }
};

/**
 * Refuses an environment secret for a Codex pool: each instance signs in to
 * ChatGPT on its own instead.
 *
 * @param {string} kind - The pool's kind
 * @param {unknown} secret - The secret given, if any
 * @returns {void}
 */
export const refuseCodexSecret = (kind, secret) => {
  if (kind === 'codex' && secret !== undefined) {
    throw invalid(
      'Codex instances have no environment secret: sign each in with vespiary runners login <pool>/<n>'
    );
  }
};

/**
 * Shows a short-lived pairing code for one Codex instance, once. The audit
 * says only that pairing started, after the refusals that need no code;
 * the code is never stored or logged.
 *
 * @param {CodexRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The code and when it expires
 */
const pair = async (ctx, request, reply) => {
  const { pool } = validate(poolParams, request.params, 'params');
  const { slot } = validate(slotBody, request.body ?? {}, 'body');
  const target = await codexTarget(ctx, ctx.deps, { pool, slot });

  await checkPairable(ctx.deps, target);
  await audit(ctx.services, request, {
    action: 'runner.pair',
    target: target.pool.id,
    data: { slot: target.slot.n, outcome: 'pairing started' },
  });

  const paired = await pairInstance(ctx, ctx.deps, target);

  reply.header('cache-control', 'no-store');

  return { pool: target.pool.name, slot: target.slot.n, ...paired };
};

/**
 * Starts a ChatGPT sign-in for one Codex instance and returns its link and
 * device code once Codex shows them.
 *
 * @param {CodexRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The sign-in
 */
const login = async (ctx, request, reply) => {
  const { pool } = validate(poolParams, request.params, 'params');
  const { slot } = validate(slotBody, request.body ?? {}, 'body');
  const target = await codexTarget(ctx, ctx.deps, { pool, slot });

  await audit(ctx.services, request, {
    action: 'runner.login',
    target: target.pool.id,
    data: { slot: target.slot.n, method: 'device' },
  });

  const view = await startLogin(ctx, ctx.deps, target);

  reply.header('cache-control', 'no-store');

  return { pool: target.pool.name, slot: target.slot.n, ...view };
};

/**
 * Where one Codex instance's sign-in is.
 *
 * @param {CodexRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The sign-in
 */
const loginState = async (ctx, request, reply) => {
  const { pool } = validate(poolParams, request.params, 'params');
  const { slot } = validate(slotQuery, request.query, 'query');
  const target = await codexTarget(ctx, ctx.deps, { pool, slot });
  const view = await loginView(ctx.deps, target, { now: ctx.clock.now() });

  reply.header('cache-control', 'no-store');

  return { pool: target.pool.name, slot: target.slot.n, ...view };
};

/** @type {RouteSpec<CodexRouteContext>[]} */
export const CODEX_ROUTES = [
  {
    method: 'POST',
    url: '/runners/:pool/pair',
    preHandler: requireAdmin(),
    handler: pair,
  },
  {
    method: 'POST',
    url: '/runners/:pool/login',
    preHandler: requireAdmin(),
    handler: login,
  },
  {
    method: 'GET',
    url: '/runners/:pool/login',
    preHandler: requireAdmin(),
    handler: loginState,
  },
];
