import { createDetector } from './detector.mjs';
import { createLoginSessions } from './login-sessions.mjs';
import { clearStaleLogins, createLoginTerminals } from './login-terminal.mjs';
import { listProviders } from './registry.mjs';
import { validateProviderRoles } from './roles.mjs';
import { registerProviderRoutes } from './routes.mjs';
import { createAccountTester } from './testers.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { LoginSessions } from './login-sessions.mjs' */
/** @import { AccountTester, LoginTerminalFactory } from './types.d.ts' */

/**
 * The providers module: validates role settings against what each provider
 * can do, registers account testers, serves provider status and runs guided
 * sign-ins.
 *
 * @param
 * {{ terminals?: LoginTerminalFactory, env?: NodeJS.ProcessEnv }}
 * [options] - How sign-ins start their CLI (tests run them on pipes), and the
 * environment detection runs in (default: the daemon's)
 * @returns {Module} The module
 */
export const createProvidersModule = (options = {}) => {
  const detector = createDetector({ env: options.env });
  /** @type {(() => void)[]} */
  let cleanups = [];
  /** @type {LoginSessions | null} */
  let logins = null;

  /**
   * The node's sign-ins, made on first use.
   *
   * @param {ModuleContext} ctx - The module context
   * @returns {LoginSessions} The sign-ins
   */
  const loginsFor = ctx => {
    logins ??= createLoginSessions({
      services: ctx.services,
      log: ctx.log,
      clock: ctx.clock,
      home: ctx.paths.home,
      /**
       * Reads the settings when a sign-in starts.
       *
       * @returns {Promise<Settings['providers']>} The `providers` section
       */
      providers: () => ctx.services.settings.get('providers'),
      terminals:
        options.terminals ?? createLoginTerminals({ runDir: ctx.paths.run }),
      /**
       * Forgets the provider's detection, so its new login shows at once.
       *
       * @param {string} provider - The provider signed in
       */
      onFinished: provider => detector.invalidate(provider),
    });

    return logins;
  };

  return {
    name: 'providers',

    /**
     * Registers the role validator and one account tester per provider.
     *
     * @param {ModuleContext} ctx - The module context
     */
    async start(ctx) {
      const { services } = ctx;

      // Tests bring their own terminals and leave the real tmux alone.
      if (!options.terminals) {
        await clearStaleLogins();
      }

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

    /** Unregisters what `start` registered and ends running sign-ins. */
    async stop() {
      await logins?.stopAll();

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
      registerProviderRoutes(app, ctx, detector, loginsFor(ctx));
    },
  };
};
