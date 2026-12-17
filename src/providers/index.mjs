import { createDetector } from './detector.mjs';
import { listProviders } from './registry.mjs';
import { validateProviderRoles } from './roles.mjs';
import { registerProviderRoutes } from './routes.mjs';
import { createAccountTester } from './testers.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { AccountTester } from './types.d.ts' */

/**
 * The providers module: validates role settings against what each provider
 * can do, registers account testers, and serves provider status.
 *
 * @returns {Module} The module
 */
export const createProvidersModule = () => {
  const detector = createDetector();
  /** @type {(() => void)[]} */
  let cleanups = [];

  return {
    name: 'providers',

    /**
     * Registers the role validator and one account tester per provider.
     *
     * @param {ModuleContext} ctx - The module context
     */
    async start(ctx) {
      const { services } = ctx;
      cleanups.push(
        services.settings.registerValidator((section, _value, all) =>
          validateProviderRoles(section, all)
        )
      );

      for (const adapter of listProviders()) {
        const test = createAccountTester(adapter, {
          home: ctx.paths.home,
          /**
           * Reads the settings at test time, so a tester sees later edits.
           *
           * @returns {Promise<Settings['providers']>} The `providers` section
           */
          providers: () => services.settings.get('providers'),
        });
        /** @type {AccountTester} */
        const tester = async (account, credential) => {
          const result = await test(account, credential);

          // A login done since the last look shows up on the next one,
          // instead of after the detection cache runs out.
          detector.invalidate(adapter.id);

          return result;
        };

        cleanups.push(services.accounts.registerTester(adapter.id, tester));
      }
    },

    /** Unregisters what `start` registered. */
    async stop() {
      for (const cleanup of cleanups) {
        cleanup();
      }

      cleanups = [];
    },

    /**
     * Mounts the provider routes.
     *
     * @param {FastifyInstance} app - The API's Fastify instance
     * @param {ModuleContext} ctx - The module context
     */
    async routes(app, ctx) {
      registerProviderRoutes(app, ctx, detector);
    },
  };
};
