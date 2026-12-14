import { z } from 'zod';

import { requireAdmin, requireRead } from '#api/auth/guard.mjs';
import { actorOf, audit, validate } from '#api/helpers.mjs';
import { unavailable } from '#core/errors.mjs';

import {
  NOT_HERE,
  PANE_VIEW_LINES,
  TMUX_SESSION,
  TMUX_SOCKET,
} from './constants.mjs';
import { createOrchestrator } from './controller.mjs';
import { createTmux } from './tmux.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { Orchestrator } from './controller.mjs' */
/**
 * @import {
 *   OrchestratorDeps,
 *   OrchestratorStatus,
 *   Tmux,
 * } from './types.d.ts'
 */

/** @typedef {Omit<OrchestratorDeps, 'ctx' | 'tmux'> & { tmux?: Tmux }} OrchestratorModuleOptions */

const SESSION_ACTIONS = /** @type {const} */ (['start', 'stop', 'restart']);

const nudgeBody = z.strictObject({
  text: z.string().trim().min(1).max(4000).optional(),
});
const paneQuery = z.object({
  lines: z.coerce.number().int().min(1).max(10_000).default(PANE_VIEW_LINES),
});

/**
 * The status off the node that runs the orchestrator.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {OrchestratorModuleOptions} options - The module options, for the tmux
 * socket and session
 * @returns {Promise<Record<string, unknown>>} The status
 */
const idleStatus = async (ctx, options) => {
  const settings = await ctx.services.settings.get('orchestrator');

  return {
    state: 'stopped',
    active: false,
    leader: ctx.isLeader(),
    node: ctx.nodeId,
    enabled: settings.enabled,
    provider: settings.provider,
    model: settings.model,
    mode: settings.mode,
    session: null,
    attach: {
      socket: options.tmux?.socket ?? TMUX_SOCKET,
      session: options.tmux?.session ?? TMUX_SESSION,
    },
  };
};

/**
 * Starts, stops or restarts the session.
 *
 * @param {Orchestrator} orchestrator - The controller
 * @param {(typeof SESSION_ACTIONS)[number]} action - What to do
 * @param {{ by: string }} actor - Who asked
 * @returns {Promise<OrchestratorStatus>} The status after it
 */
const runSessionAction = (orchestrator, action, actor) => {
  if (action === 'start') {
    return orchestrator.startSession(actor);
  }

  if (action === 'stop') {
    return orchestrator.stopSession(actor);
  }

  return orchestrator.restart(actor);
};

/**
 * Mounts the start, stop and restart routes.
 *
 * @param {FastifyInstance} app - The API server
 * @param {ModuleContext} ctx - The module context
 * @param {() => Orchestrator} current - The running controller; throws off its
 * node
 * @returns {void}
 */
const registerSessionRoutes = (app, ctx, current) => {
  for (const action of SESSION_ACTIONS) {
    app.post(
      `/orchestrator/${action}`,
      { preHandler: requireAdmin() },
      async request => {
        const orchestrator = current();
        const actor = actorOf(request);
        const status = await runSessionAction(orchestrator, action, actor);
        await audit(ctx.services, request, {
          action: `orchestrator.${action}`,
          target: ctx.nodeId,
        });

        return status;
      }
    );
  }
};

/**
 * Mounts the orchestrator's routes.
 *
 * @param {FastifyInstance} app - The API server
 * @param {ModuleContext} ctx - The module context
 * @param
 * {{ controller: () => Orchestrator | null, options: OrchestratorModuleOptions }}
 * module - The controller and the module options
 * @returns {void}
 */
const registerRoutes = (app, ctx, { controller, options }) => {
  /**
   * The running controller.
   *
   * @returns {Orchestrator} The controller
   */
  const current = () => {
    const instance = controller();
    if (!instance) {
      throw unavailable(NOT_HERE);
    }

    return instance;
  };

  app.get('/orchestrator/status', { preHandler: requireRead() }, async () => {
    const instance = controller();

    return instance ? instance.status() : idleStatus(ctx, options);
  });

  app.get(
    '/orchestrator/pane',
    { preHandler: requireAdmin() },
    async request => {
      const { lines } = validate(paneQuery, request.query, 'query');

      return current().pane({ lines });
    }
  );

  registerSessionRoutes(app, ctx, current);

  app.post(
    '/orchestrator/nudge',
    { preHandler: requireAdmin() },
    async request => {
      const { text } = validate(nudgeBody, request.body, 'body');
      const result = await current().nudge({ by: actorOf(request).by, text });
      await audit(ctx.services, request, {
        action: 'orchestrator.nudge',
        target: ctx.nodeId,
        data: { message: Boolean(text) },
      });

      return result;
    }
  );
};

/**
 * The `orchestrator` module (leader only). Routes are mounted on every node;
 * off the leader they report the orchestrator as not running here and refuse
 * actions.
 *
 * @param {OrchestratorModuleOptions} [options] - Dependencies to replace, for
 * tests
 * @returns {Module} The module
 */
export const createOrchestratorModule = (options = {}) => {
  /** @type {Orchestrator | null} */
  let controller = null;

  /**
   * The controller, when it runs on this node.
   *
   * @returns {Orchestrator | null} The controller
   */
  const getController = () => controller;

  return {
    name: 'orchestrator',
    leaderOnly: true,

    /**
     * Starts the controller: this node leads.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      const instance = createOrchestrator({
        ...options,
        ctx,
        tmux: options.tmux ?? createTmux(),
      });
      await instance.start();
      controller = instance;
    },

    /**
     * Stops the controller; the session keeps running for the next leader.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      const instance = controller;
      controller = null;
      await instance?.stop();
    },

    /**
     * Mounts the orchestrator routes, which reach the controller once it
     * exists.
     *
     * @param {FastifyInstance} app - The API server
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async routes(app, ctx) {
      registerRoutes(app, ctx, { controller: getController, options });
    },
  };
};
