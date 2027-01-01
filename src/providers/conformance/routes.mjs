import { z } from 'zod';

import { audit } from '#api/audit.mjs';
import { requireAdmin } from '#api/auth/guard.mjs';
import { mountRoutes } from '#api/mount-routes.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { conflict } from '#core/errors.mjs';

import { getProvider } from '../registry.mjs';
import { CHECKS, notSupported } from './checks.mjs';
import { findTarget, runCheck } from './trial.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Detector } from '../types.d.ts' */
/** @import { Check, CheckResult } from './types.d.ts' */

const options = {
  model: z.string().trim().min(1).max(200).optional(),
  accountId: z.string().min(1).max(200).optional(),
};

export const conformBody = z.strictObject({
  check: z.enum(CHECKS.filter(check => !check.acpOnly).map(check => check.id)),
  ...options,
});

export const acpConformBody = z.strictObject({
  check: z.enum(CHECKS.map(check => check.id)),
  ...options,
});

/**
 * A check through the adapter hands it an account's login, as turning it on
 * does.
 *
 * @returns {{ line: 'commands', sentence: string }} The action
 */
const runsAdapter = () => ({
  line: 'commands',
  sentence: 'Check the ACP adapter for real with an account’s login',
});

/**
 * Runs the check a request asks for, or says that the provider does not support
 * it.
 *
 * @param {{ ctx: ModuleContext, detector: Detector, env: NodeJS.ProcessEnv }}
 * node - This node, its detector and the environment the CLIs get
 * @param {FastifyRequest} request - The request
 * @param {{ signal: AbortSignal, acp: boolean }} run - What stops it, and
 * whether it goes through the ACP adapter
 * @returns {Promise<CheckResult>} The result
 */
const conform = async ({ ctx, detector, env }, request, { signal, acp }) => {
  const { id } = validate(idParams, request.params);
  const schema = acp ? acpConformBody : conformBody;
  const { check: name, ...asked } = validate(schema, request.body);
  const check = /** @type {Check} */ (CHECKS.find(item => item.id === name));
  const target = await findTarget(ctx, detector, getProvider(id), {
    ...asked,
    acp,
  });
  const reason = notSupported(check, target);
  if (reason) {
    return {
      check: name,
      ok: null,
      detail: reason,
      ms: 0,
      version: target.detected.version ?? null,
    };
  }

  await audit(ctx.services, request, {
    action: 'provider.conform',
    target: id,
    data: {
      check: name,
      model: target.model,
      accountId: target.account?.id ?? null,
      ...(acp && { acp }),
    },
  });

  return runCheck({ ctx, env }, target, check, signal);
};

/**
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @param {(request: FastifyRequest, reply: FastifyReply, acp: boolean) =>
 * Promise<CheckResult>} alone - Runs one check at a time
 */
const mountChecks = (app, ctx, alone) => {
  /**
   * @param {FastifyRequest} request - A check with the CLI
   * @param {FastifyReply} reply - The reply
   * @returns {Promise<CheckResult>} The result
   */
  const withCli = (request, reply) => alone(request, reply, false);
  /**
   * @param {ModuleContext} _ctx - This node
   * @param {FastifyRequest} request - A check through the adapter
   * @param {FastifyReply} reply - The reply
   * @returns {Promise<CheckResult>} The result
   */
  const withAdapter = (_ctx, request, reply) => alone(request, reply, true);
  app.post('/providers/:id/conform', { preHandler: requireAdmin() }, withCli);
  mountRoutes(app, ctx, [
    {
      method: 'POST',
      url: '/providers/:id/acp/conform',
      preHandler: requireAdmin(),
      sensitive: { lines: ['commands'], action: runsAdapter },
      handler: withAdapter,
    },
  ]);
};

/**
 * Mounts `POST /providers/:id/conform`, which runs one check of a provider for
 * real, and `POST /providers/:id/acp/conform`, which runs it through the ACP
 * adapter. Admin only, since it spends an account's tokens.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @param {Detector} detector - The caching detector
 * @param {NodeJS.ProcessEnv} [env] - The environment the CLIs get
 * @returns {() => Promise<void>} Stops the running checks and waits for them
 */
export const registerConformRoute = (app, ctx, detector, env = process.env) => {
  /** @type {Map<string, { stop: AbortController, check: Promise<CheckResult> }>} */
  const running = new Map();

  /**
   * Runs one check of a provider at a time, and stops it when its request is
   * dropped.
   *
   * @param {FastifyRequest} request - The request
   * @param {FastifyReply} reply - The reply
   * @param {boolean} acp - Whether it goes through the ACP adapter
   * @returns {Promise<CheckResult>} The result
   */
  const alone = async (request, reply, acp) => {
    const { id } = validate(idParams, request.params);
    if (running.has(id)) {
      throw conflict(`A check of ${id} is already running on this node`);
    }

    const stop = new AbortController();
    reply.raw.once('close', () => stop.abort());
    const check = conform({ ctx, detector, env }, request, {
      signal: stop.signal,
      acp,
    });
    running.set(id, { stop, check });
    try {
      const result = await check;

      return result;
    } finally {
      running.delete(id);
    }
  };

  mountChecks(app, ctx, alone);

  return async () => {
    const checks = [...running.values()];
    for (const { stop } of checks) {
      stop.abort();
    }

    await Promise.allSettled(checks.map(({ check }) => check));
  };
};
