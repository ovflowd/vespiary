import { untilStoreAnswers } from '#store/until-answers.mjs';

import { validateGateSettings, writeGateConfig } from './gate-settings.mjs';
import { registerSecurityRoutes } from './routes.mjs';

/** @import { Module, ModuleContext } from '#src/types.d.ts' */

/** The settings sections the gate config is built from. */
const GATE_SECTIONS = new Set(['security', 'messaging']);

/**
 * Rewrites the gate config, logging a failure instead of throwing: it runs
 * detached from the event that caused it. While the database is away it tries
 * again, or a rule that was saved would not hold until the next change.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
const rewriteGateConfig = async ctx => {
  try {
    await untilStoreAnswers(() => writeGateConfig(ctx), {
      log: ctx.log,
      failure: 'could not rewrite the gate config',
    });
  } catch (error) {
    ctx.log.error({ err: error }, 'could not rewrite the gate config');
  }
};

/**
 * Serializes gate config rewrites. Two concurrent rewrites can finish out of
 * order, leaving the older settings on disk, so a change that arrives during a
 * rewrite only schedules one more pass after it.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {(ctx: ModuleContext) => Promise<void>} [write] - One rewrite pass
 * @returns {() => Promise<void>} Requests a rewrite; resolves once the config
 * on disk reflects the settings as of the request
 */
export const createGateRewriter = (ctx, write = rewriteGateConfig) => {
  /** @type {Promise<void> | null} */
  let running = null;
  let pending = false;

  /** Rewrites until no request arrived during the last pass. */
  const drain = async () => {
    while (pending) {
      pending = false;
      await write(ctx);
    }

    running = null;
  };

  return () => {
    pending = true;
    running ??= drain();

    return running;
  };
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
      const rewrite = createGateRewriter(ctx);
      cleanups.push(
        ctx.services.settings.registerValidator(validateGateSettings),
        ctx.events.on('settings.changed', event => {
          if (GATE_SECTIONS.has(String(event.data.section))) {
            void rewrite();
          }
        })
      );
      // Only now, or a change while it reads would be missed. Writes take turns,
      // so the one for such a change comes after it.
      await writeGateConfig(ctx);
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
