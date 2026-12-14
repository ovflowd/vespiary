import { registerWebRoutes } from '../routes/web.mjs';
import { registerAuthRoutes } from './routes.mjs';

/** @import { Module, ModuleContext } from '#src/types.d.ts' */

/**
 * Hands out the first-run setup code. Only the leader does, so cluster
 * members never replace each other's code; the code is logged once and a
 * fresh one is always available through `vespiary setup-code`
 * (POST /auth/setup-code).
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
const announceSetupCode = async ctx => {
  const log = ctx.log.child({ component: 'auth' });
  const state = await ctx.services.webSessions.setupState();

  if (state.completed) {
    return;
  }

  if (!ctx.isLeader()) {
    log.info(
      'dashboard setup is not complete: run `vespiary setup-code` on the leader for a setup code'
    );

    return;
  }

  const created = await ctx.services.webSessions.createSetupCode();

  if (!created) {
    return;
  }

  const url = `http://localhost:${ctx.config.listen.port}/`;

  log.warn(
    { expiresAt: new Date(created.expiresAt).toISOString() },
    `dashboard setup code: ${created.code} (valid 30 min; open ${url} and enter it, or run \`vespiary setup-code\` for a new one)`
  );
};

/**
 * The dashboard's authentication: passkey routes under /api/v1, the
 * dashboard itself at /, and the setup code announcement at start.
 *
 * @returns {Module} The auth module
 */
export const createAuthModule = () => ({
  name: 'auth',
  start: announceSetupCode,
  routes: registerAuthRoutes,
  rootRoutes: registerWebRoutes,
});
