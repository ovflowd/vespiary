import { authOf } from '#api/auth/caller.mjs';
import { requireRead } from '#api/auth/guard.mjs';
import { visibleJobItems } from '#api/auth/scope/visibility.mjs';
import { executorQuery } from '#api/query-schemas.mjs';
import { validate } from '#api/validation.mjs';

import { createExecutor } from './executor.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { Executor, ExecutorOptions } from './types.d.ts' */

/**
 * The executor module: leases jobs for this node, runs each through the
 * detached exec wrapper, and reattaches to them after a restart.
 *
 * @param {ExecutorOptions} [options] - Options for the executor
 * @returns {Module} The module
 */
export const createExecutorModule = (options = {}) => {
  /** @type {Executor | null} */
  let executor = null;

  return {
    name: 'executor',

    /**
     * Creates the executor and starts leasing; reattaches the jobs this node
     * held.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      const created = createExecutor(ctx, options);
      await created.start();
      executor = created;
    },

    /**
     * Stops the executor; running agents keep running.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      const current = executor;
      executor = null;
      await current?.stop();
    },

    /**
     * Serves the executor's status at `/executor`: of the running jobs, only
     * those of a caller's projects when it is limited to some.
     *
     * @param {FastifyInstance} app - The API's Fastify instance
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async routes(app, ctx) {
      app.get('/executor', { preHandler: requireRead() }, async request => {
        const { probe } = validate(executorQuery, request.query, 'query');
        if (!executor) {
          return { nodeId: ctx.nodeId, running: false, jobs: [] };
        }

        const status = await executor.status();
        const auth = authOf(request);
        // It starts a process and names folders of this machine.
        if (probe && auth.role === 'admin') {
          status.probe = await executor.probe();
        }
        const jobs = await visibleJobItems(ctx.services, auth, status.jobs);
        const deferred = await visibleJobItems(
          ctx.services,
          auth,
          status.deferred.map(id => ({ id }))
        );

        return {
          ...status,
          jobs,
          deferred: deferred.map(item => item.id),
          running: true,
        };
      });
    },
  };
};
