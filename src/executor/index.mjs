import { requireRead } from '#api/auth/guard.mjs';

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
     * Serves the executor's status at `/executor`.
     *
     * @param {FastifyInstance} app - The API's Fastify instance
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async routes(app, ctx) {
      app.get('/executor', { preHandler: requireRead() }, async () => {
        if (!executor) {
          return { nodeId: ctx.nodeId, running: false, jobs: [] };
        }

        const status = await executor.status();

        return { ...status, running: true };
      });
    },
  };
};
