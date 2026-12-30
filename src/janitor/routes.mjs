import { z } from 'zod';

import { audit } from '#api/audit.mjs';
import { requireEverywhere, requireWholeRead } from '#api/auth/guard.mjs';
import { validate } from '#api/validation.mjs';

import { cleanupWaits } from './empty-store.mjs';
import { janitorNodeId, nodeReport, nodeRun } from './remote.mjs';
import { passSchema } from './schemas.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { JanitorReport } from './types.d.ts' */

/** A node by id or name; this one when left out. */
const nodeRef = z.string().min(1).max(100).optional();

export const runBody = passSchema.extend({ node: nodeRef });

export const reportQuery = z.strictObject({ node: nodeRef });

/**
 * The last report, and manual passes (dry runs unless asked to apply), of
 * this node or, through the primary, another.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {object} module - The module's context and runner
 * @param {ModuleContext} module.ctx - The module context
 * @param
 * {(ctx: ModuleContext, request: { apply: boolean, full: boolean }) => Promise<JanitorReport>}
 * module.run - Runs one pass
 * @returns {void}
 */
export const registerRoutes = (app, { ctx, run }) => {
  app.get(
    '/janitor/report',
    { preHandler: requireWholeRead() },
    async request => {
      const query = validate(reportQuery, request.query, 'query');
      const nodeId = await janitorNodeId(ctx, query.node);
      const report = await nodeReport(ctx, nodeId);
      const waits = await cleanupWaits(ctx);

      return { report, ...(waits && nodeId === ctx.nodeId && { waits }) };
    }
  );
  app.post(
    '/janitor/run',
    { preHandler: requireEverywhere('operate') },
    async request => {
      const body = validate(runBody, request.body, 'body');
      const nodeId = await janitorNodeId(ctx, body.node);
      const pass = { apply: body.apply, full: body.full };

      /**
       * Audits a real pass, one that failed included: a satellite whose answer
       * timed out or whose tunnel dropped may have deleted files already.
       *
       * @param {Record<string, unknown>} [failure] - Why it failed
       * @returns {Promise<void>}
       */
      const audited = async failure => {
        if (body.apply) {
          await audit(ctx.services, request, {
            action: 'janitor.run',
            target: nodeId,
            data: { ...pass, ...failure },
          });
        }
      };

      try {
        const report = await nodeRun(ctx, { nodeId, ...pass }, next =>
          run(ctx, next)
        );

        await audited();

        return { report };
      } catch (error) {
        await audited({ error: /** @type {Error} */ (error).message });

        throw error;
      }
    }
  );
};
