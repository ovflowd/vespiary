import { registerWebRoutes } from "../routes/web.js";
import { registerAuthRoutes } from "./routes.js";

/** @import { ModuleContext } from '../../modules.js' */

/**
 * Hands out the first-run setup code. Only the leader does, so cluster members never replace each other's code; the
 * code is logged once and a fresh one is always available through `vespiary setup-code` (POST /auth/setup-code).
 * @param {ModuleContext} ctx
 */
async function announceSetupCode(ctx) {
  const log = ctx.log.child({ component: "auth" });
  const state = await ctx.services.webSessions.setupState();
  if (state.completed) return;
  if (!ctx.isLeader()) {
    log.info("dashboard setup is not complete: run `vespiary setup-code` on the leader for a setup code");
    return;
  }
  const created = await ctx.services.webSessions.createSetupCode();
  if (!created) return;
  const port = ctx.config.listen.port;
  log.warn(
    { expiresAt: new Date(created.expiresAt).toISOString() },
    `dashboard setup code: ${created.code} (valid 30 min; open http://localhost:${port}/ and enter it, or run ` +
      "`vespiary setup-code` for a new one)",
  );
}

/** @returns {import('../../modules.js').Module} */
export function createModule() {
  return {
    name: "auth",
    async start(ctx) {
      await announceSetupCode(ctx);
    },
    async routes(app, ctx) {
      await registerAuthRoutes(app, ctx);
    },
    async rootRoutes(app, ctx) {
      await registerWebRoutes(app, ctx);
    },
  };
}
