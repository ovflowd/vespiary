import { createHub } from './hub.mjs';
import { validateMessagingSettings } from './platforms/index.mjs';
import { registerMessagingRoutes } from './routes/index.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { Hub } from './hub.mjs' */
/** @import { HubOptions } from './types.d.ts' */

/**
 * Chat platforms (WhatsApp, Telegram, Discord, Slack). Leader-only: exactly one
 * node in the cluster holds the connections; routes are mounted everywhere and
 * answer from the shared store, or point to the leader.
 *
 * @param {HubOptions} [options] - Adapter overrides, intervals and transcriber
 * @returns {Module & { hub: () => Hub | null }} The module, and its hub while
 * it runs
 */
export const createMessagingModule = (options = {}) => {
  /** @type {Hub | null} */
  let hub = null;
  let validatorRegistered = false;

  /**
   * Registers the channel validator with the settings service, once.
   *
   * @param {ModuleContext} ctx - Module context
   * @returns {void}
   */
  const registerValidator = ctx => {
    if (validatorRegistered) {
      return;
    }

    validatorRegistered = true;
    ctx.services.settings.registerValidator(validateMessagingSettings);
  };

  return {
    name: 'messaging',
    leaderOnly: true,

    /**
     * Connects the channels on the leader.
     *
     * @param {ModuleContext} ctx - Module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      registerValidator(ctx);

      const created = createHub(ctx, options);

      await created.start();
      hub = created;
    },

    /**
     * Disconnects the channels and drops the hub.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      const current = hub;

      hub = null;
      await current?.stop();
    },

    /**
     * Mounts the messaging routes. Routes are mounted on every node at boot,
     * which also makes this the one hook that runs on non-leaders: the channel
     * validator must apply wherever settings are written.
     *
     * @param {FastifyInstance} app - The API server
     * @param {ModuleContext} ctx - Module context
     * @returns {Promise<void>}
     */
    async routes(app, ctx) {
      registerValidator(ctx);
      await registerMessagingRoutes(app, ctx, () => hub);
    },

    /**
     * The running hub.
     *
     * @returns {Hub | null} The hub, or null when this node does not lead
     */
    hub: () => hub,
  };
};
