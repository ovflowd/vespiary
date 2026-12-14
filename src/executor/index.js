import { requireRead } from "../api/auth/guard.js";
import { createExecutor } from "./executor.js";

/** @import { ExecutorOptions, Executor } from './executor.js' */

/**
 * Leases jobs for this node, runs each through the detached exec wrapper, and reattaches to them after a restart.
 * @param {ExecutorOptions} [options]
 * @returns {import('../modules.js').Module}
 */
export function createModule(options = {}) {
  /** @type {Executor | null} */
  let executor = null;
  return {
    name: "executor",

    async start(ctx) {
      const created = createExecutor(ctx, options);
      await created.start();
      executor = created;
    },

    async stop() {
      const current = executor;
      executor = null;
      await current?.stop();
    },

    async routes(app, ctx) {
      app.get("/executor", { preHandler: requireRead() }, async () => {
        if (!executor) return { nodeId: ctx.nodeId, running: false, jobs: [] };
        const status = await executor.status();
        return { ...status, running: true };
      });
    },
  };
}
