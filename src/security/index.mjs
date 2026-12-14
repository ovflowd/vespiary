import { validateGateSettings, writeGateConfig } from './gate-settings.mjs';
import { registerSecurityRoutes } from './routes.mjs';

/** @import { Module, ModuleContext } from '#src/types.d.ts' */

/** The settings sections the gate config is built from. */
const GATE_SECTIONS = new Set(['security', 'messaging']);

/**
 * Rewrites the gate config, logging a failure instead of throwing: it runs
 * detached from the event that caused it.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
const rewriteGateConfig = async ctx => {
  try {
    await writeGateConfig(ctx);
  } catch (error) {
    ctx.log.error({ err: error }, 'could not rewrite the gate config');
  }
};

/**
 * The `security` module: keeps `$VESPIARY_HOME/gate.json` (read by every
 * `vespiary gate` hook process) in step with the settings, validates gate
 * settings, and serves the gate's rules, a dry-run checker and its audit log.
 *
 * @returns {Module} The module
 */
export const createSecurityModule = () => {
  /** @type {(() => void)[]} */
  let cleanups = [];

  return {
    name: 'security',

    /**
     * Writes the gate config and follows the settings that shape it.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      await writeGateConfig(ctx);
      cleanups.push(
        ctx.services.settings.registerValidator(validateGateSettings),
        ctx.events.on('settings.changed', event => {
          if (GATE_SECTIONS.has(String(event.data.section))) {
            void rewriteGateConfig(ctx);
          }
        })
      );
    },

    /**
     * Stops following the settings.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      for (const cleanup of cleanups) {
        cleanup();
      }

      cleanups = [];
    },

    routes: registerSecurityRoutes,
  };
};
