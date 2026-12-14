import { createHub } from "./hub.js";
import { validateMessagingSettings } from "./platforms/index.js";
import { registerMessagingRoutes } from "./routes.js";

/** @import { Module, ModuleContext } from '../modules.js' */
/** @import { HubOptions, Hub } from './hub.js' */

export { enqueueNotification } from "./outbox.js";

/**
 * Chat platforms (WhatsApp, Telegram, Discord, Slack). Leader-only: exactly one node in the cluster holds the
 * connections; routes are mounted everywhere and answer from the shared store, or point to the leader.
 * @param {HubOptions} [options]
 * @returns {Module & { hub: () => Hub | null }}
 */
export function createModule(options = {}) {
  /** @type {Hub | null} */
  let hub = null;
  let validatorRegistered = false;

  /** @param {ModuleContext} ctx */
  const registerValidator = (ctx) => {
    if (validatorRegistered) return;
    validatorRegistered = true;
    ctx.services.settings.registerValidator(validateMessagingSettings);
  };

  return {
    name: "messaging",
    leaderOnly: true,

    async start(ctx) {
      registerValidator(ctx);
      const created = createHub(ctx, options);
      await created.start();
      hub = created;
    },

    async stop() {
      const current = hub;
      hub = null;
      await current?.stop();
    },

    // Routes are mounted on every node at boot, which also makes this the one hook that runs on non-leaders:
    // the channel validator must apply wherever settings are written.
    async routes(app, ctx) {
      registerValidator(ctx);
      await registerMessagingRoutes(app, ctx, () => hub);
    },

    hub: () => hub,
  };
}
