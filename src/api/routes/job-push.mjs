import { createHash } from 'node:crypto';

import { z } from 'zod';

import { forbidden } from '#core/errors.mjs';
import { pushJob, recoverPush } from '#executor/push-job.mjs';
import { scrubText } from '#services/logs/redaction.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAction, requireAdmin } from '../auth/guard.mjs';
import { withoutSeenTests } from '../auth/scope/visibility.mjs';
import { idParams, validate } from '../validation.mjs';
import { assertMayChangeJob } from './queue-again.mjs';

/** @import { Job } from '#services/types.d.ts' */
/** @import { FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const recoverySchema = z.strictObject({
  destination: z.string().min(1),
});

/** @type {RouteSpec[]} */
export const PUSH_ROUTES = [
  {
    method: 'POST',
    url: '/jobs/:id/recover-push',
    preHandler: requireAdmin(),
    /**
     * Authorizes one destination without logging its raw URL.
     *
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Job id, destination and actor
     * @returns {Promise<Job>} Updated job
     */
    async handler(ctx, request) {
      if (authOf(request).via !== 'web') {
        throw forbidden('Recovery requires an owner dashboard session');
      }
      const { id } = validate(idParams, request.params, 'params');
      const { destination } = validate(recoverySchema, request.body, 'body');
      const data = {
        destinationSha256: createHash('sha256')
          .update(destination)
          .digest('hex'),
      };
      const entry = { target: id, data };
      await audit(ctx.services, request, {
        ...entry,
        action: 'job.recover-push.requested',
      });
      let job;
      try {
        job = await recoverPush(ctx, id, destination);
      } catch (error) {
        await audit(ctx.services, request, {
          ...entry,
          action: 'job.recover-push.failed',
        });
        throw error;
      }
      await audit(ctx.services, request, {
        ...entry,
        action: 'job.recover-push',
      });
      return job;
    },
  },
  {
    method: 'POST',
    url: '/jobs/:id/push',
    preHandler: requireAction('steer'),
    /**
     * Publishes one saved branch with the project's current account.
     *
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Job id and actor
     * @returns {Promise<Job>} Updated job
     */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      await assertMayChangeJob(ctx, request, id, 'steer');
      let job;
      try {
        job = await pushJob(ctx, id);
      } catch (error) {
        const reason = scrubText(/** @type {Error} */ (error).message);
        await audit(ctx.services, request, {
          action: 'job.push.failed',
          target: id,
          data: { reason },
        });
        throw error;
      }
      await audit(ctx.services, request, { action: 'job.push', target: id });
      return withoutSeenTests(authOf(request), job);
    },
  },
];
