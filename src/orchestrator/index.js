import { z } from "zod";

import { requireAdmin, requireRead } from "../api/auth/guard.js";
import { actorOf, audit, validate } from "../api/helpers.js";
import { unavailable } from "../core/errors.js";
import { createOrchestrator } from "./controller.js";
import { createTmux, TMUX_SESSION, TMUX_SOCKET } from "./tmux.js";

/** @import { Orchestrator, OrchestratorDeps } from './controller.js' */
/** @import { ModuleContext } from '../modules.js' */

const nudgeBody = z.strictObject({ text: z.string().trim().min(1).max(4000).optional() });
const paneQuery = z.object({ lines: z.coerce.number().int().min(1).max(10_000).default(200) });

/**
 * @typedef {Omit<OrchestratorDeps, 'ctx' | 'tmux'> & { tmux?: import('./tmux.js').Tmux }} OrchestratorModuleOptions
 */

/**
 * The `orchestrator` module (leader only). Routes are mounted on every node; off the leader they report the
 * orchestrator as not running here and refuse actions.
 * @param {OrchestratorModuleOptions} [options]
 * @returns {import('../modules.js').Module}
 */
export function createModule(options = {}) {
  /** @type {Orchestrator | null} */
  let controller = null;

  const current = () => {
    if (!controller) throw unavailable("the orchestrator runs on the cluster leader; this node is not running it");
    return controller;
  };

  /** @param {ModuleContext} ctx */
  const idleStatus = async (ctx) => {
    const settings = await ctx.services.settings.get("orchestrator");
    return {
      state: "stopped",
      active: false,
      leader: ctx.isLeader(),
      node: ctx.nodeId,
      enabled: settings.enabled,
      provider: settings.provider,
      model: settings.model,
      mode: settings.mode,
      session: null,
      attach: { socket: options.tmux?.socket ?? TMUX_SOCKET, session: options.tmux?.session ?? TMUX_SESSION },
    };
  };

  return {
    name: "orchestrator",
    leaderOnly: true,

    async start(ctx) {
      const instance = createOrchestrator({ ...options, ctx, tmux: options.tmux ?? createTmux() });
      await instance.start();
      controller = instance;
    },

    async stop() {
      const instance = controller;
      controller = null;
      await instance?.stop();
    },

    async routes(app, ctx) {
      app.get("/orchestrator/status", { preHandler: requireRead() }, async () => {
        if (!controller) return idleStatus(ctx);
        return controller.status();
      });

      app.get("/orchestrator/pane", { preHandler: requireAdmin() }, async (request) => {
        const { lines } = validate(paneQuery, request.query, "query");
        return current().pane({ lines });
      });

      for (const action of /** @type {const} */ (["start", "stop", "restart"])) {
        app.post(`/orchestrator/${action}`, { preHandler: requireAdmin() }, async (request) => {
          const orchestrator = current();
          const actor = actorOf(request);
          const run = {
            start: () => orchestrator.startSession(actor),
            stop: () => orchestrator.stopSession(actor),
            restart: () => orchestrator.restart(actor),
          }[action];
          const status = await run();
          await audit(ctx.services, request, `orchestrator.${action}`, ctx.nodeId);
          return status;
        });
      }

      app.post("/orchestrator/nudge", { preHandler: requireAdmin() }, async (request) => {
        const { text } = validate(nudgeBody, request.body, "body");
        const result = await current().nudge({ by: actorOf(request).by, text });
        await audit(ctx.services, request, "orchestrator.nudge", ctx.nodeId, { message: Boolean(text) });
        return result;
      });
    },
  };
}
