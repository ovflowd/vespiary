import { OAUTH_SWEEP_MS } from '#api/auth/oauth/constants.mjs';
import { followApprover } from '#api/auth/oauth/grants.mjs';
import {
  registerOAuthAdminRoutes,
  registerOAuthRoutes,
} from '#api/auth/oauth/routes.mjs';
import { createOAuthStore } from '#api/auth/oauth/store.mjs';
import { every } from '#core/schedule.mjs';

import { SESSION_SWEEP_MS } from './constants.mjs';
import { createSessions } from './sessions.mjs';
import { registerMcpRoutes } from './transport.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { McpSessions } from './types.d.ts' */

/**
 * The MCP server at `/mcp` on every node, with the OAuth authorization
 * server people's MCP clients sign in through, and its admin API under
 * /api/v1/mcp. Calls are stateless, so a cluster can answer from anywhere;
 * only clients that can confirm destructive steps hold a session, on the
 * node they reached, ended once it sits idle. OAuth state lives in the
 * store, which every node sweeps.
 *
 * @param {{ sessions?: McpSessions }} [options] - The sessions, for tests
 * @returns {Module} The MCP module
 */
export const createMcpModule = (options = {}) => {
  const sessions = options.sessions ?? createSessions();
  /** @type {NodeJS.Timeout[]} */
  let timers = [];
  /** @type {(() => void) | null} */
  let unfollow = null;

  return {
    name: 'mcp',
    routes: registerOAuthAdminRoutes,
    /**
     * Mounts the OAuth endpoints and `/mcp` at the root.
     *
     * @param {FastifyInstance} app - The root scope
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async rootRoutes(app, ctx) {
      await registerOAuthRoutes(app, ctx);
      await registerMcpRoutes(app, ctx, sessions);
    },
    /**
     * Ends idle sessions every minute, so a session whose client left or
     * whose token was revoked does not wait for the next one to open, and
     * drops expired OAuth state every hour, so it does not wait for the next
     * token or registration. Makes the grants a person approved follow
     * their roles and permissions as soon as those change.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      const log = ctx.log.child({ component: 'mcp' });
      const oauth = createOAuthStore(ctx);

      unfollow = ctx.services.people.onAccessChange(personId =>
        followApprover(
          { services: ctx.services, store: oauth, clock: ctx.clock },
          personId
        )
      );

      timers = [
        every(
          SESSION_SWEEP_MS,
          () => sessions.endIdle(ctx.clock.now()),
          error => log.warn({ err: error }, 'ending idle MCP sessions failed')
        ),
        every(
          OAUTH_SWEEP_MS,
          () => oauth.sweep(),
          error =>
            log.warn({ err: error }, 'dropping expired OAuth state failed')
        ),
      ];
    },
    /**
     * Stops the sweeps and the grants following people, and ends this
     * node's sessions.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      unfollow?.();
      unfollow = null;

      for (const timer of timers) {
        clearInterval(timer);
      }

      timers = [];
      await sessions.closeAll();
    },
  };
};
