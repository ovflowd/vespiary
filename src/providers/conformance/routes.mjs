import { z } from 'zod';

import { audit } from '#api/audit.mjs';
import { requireAdmin } from '#api/auth/guard.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { conflict } from '#core/errors.mjs';

import { getProvider } from '../registry.mjs';
import { CHECKS, notSupported } from './checks.mjs';
import { findTarget, runCheck } from './trial.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Detector } from '../types.d.ts' */
/** @import { Check, CheckResult } from './types.d.ts' */

export const conformBody = z.strictObject({
  check: z.enum(CHECKS.map(check => check.id)),
  model: z.string().trim().min(1).max(200).optional(),
  accountId: z.string().min(1).max(200).optional(),
});

/**
 * Mounts `POST /providers/:id/conform`, which runs one check of a provider for
 * real. Admin only, since it spends an account's tokens.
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
   * Runs the check, or says that the provider does not support it.
   *
   * @param {FastifyRequest} request - The request
   * @param {AbortSignal} signal - Stops the run
   * @returns {Promise<CheckResult>} The result
   */
  const conform = async (request, signal) => {
    const { id } = validate(idParams, request.params);
    const { check: name, ...options } = validate(conformBody, request.body);
    const check = /** @type {Check} */ (CHECKS.find(item => item.id === name));
    const target = await findTarget(ctx, detector, getProvider(id), options);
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
      },
    });

    return runCheck({ ctx, env }, target, check, signal);
  };

  app.post(
    '/providers/:id/conform',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);
      if (running.has(id)) {
        throw conflict(`A check of ${id} is already running on this node`);
      }

      const stop = new AbortController();
      reply.raw.once('close', () => stop.abort());
      const check = conform(request, stop.signal);
      running.set(id, { stop, check });
      try {
        const result = await check;

        return result;
      } finally {
        running.delete(id);
      }
    }
  );

  return async () => {
    const checks = [...running.values()];
    for (const { stop } of checks) {
      stop.abort();
    }

    await Promise.allSettled(checks.map(({ check }) => check));
  };
};
