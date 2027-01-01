import { registerAcpRoutes } from './acp/routes.mjs';
import { registerConformRoute } from './conformance/routes.mjs';
import { createDetector, registerDetector } from './detector.mjs';
import { serverUserProblem } from './local/local-fetch.mjs';
import { createModelManager } from './local/manager.mjs';
import { registerModelRoutes } from './local/model-routes.mjs';
import { registerModelManager } from './local/registry.mjs';
import { createLoginSessions } from './login-sessions.mjs';
import { clearStaleLogins, createLoginTerminals } from './login-terminal.mjs';
import { registerLoginTools } from './login-tools.mjs';
import { registerLoginSessions } from './primary-logins.mjs';
import { listProviders } from './registry.mjs';
import { validateProviderRoles } from './roles.mjs';
import { registerProviderRoutes } from './routes.mjs';
import { createAccountTester } from './testers.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { SettingsValidator } from '#services/types.d.ts' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { LoginSessions } from './login-sessions.mjs' */
/** @import { ModelManager } from './local/types.d.ts' */
/**
 * @import {
 *   AccountTester,
 *   Detector,
 *   LoginTerminalFactory,
 *   ProviderAdapter,
 * } from './types.d.ts'
 */

/**
 * Starts this node's model manager and makes it reachable over the tunnel.
 * A pull or removal makes detection look again, so the model shows in this
 * node's pickers at once.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Detector} detector - The caching detector
 * @param {typeof fetch} [fetcher] - How runtimes are reached, for tests
 * @returns {ModelManager} The manager
 */
const startModels = (ctx, detector, fetcher) => {
  const models = createModelManager({
    clock: ctx.clock,
    fetch: fetcher,
    /**
     * Reads the settings on each call, so a changed URL counts at once.
     *
     * @returns {Promise<Settings['providers']>} The `providers` section
     */
    providers: () => ctx.services.settings.get('providers'),
    /**
     * Forgets the runtime's detection.
     *
     * @param {string} runtime - The runtime whose models changed
     * @returns {void}
     */
    onChange: runtime => detector.invalidate(runtime),
  });

  registerModelManager(ctx, models);

  return models;
};

/**
 * Shares the command and environment between sign-ins and account tests.
 *
 * @param {ModuleContext} ctx - This node
 * @param {NodeJS.ProcessEnv} [env] - CLI search path
 * @returns {{home: string, node: string, env: NodeJS.ProcessEnv | undefined,
 * providers: () => Promise<Settings['providers']>}}
 * Login settings with a fresh provider-settings reader.
 */
const loginSettings = (ctx, env) => ({
  home: ctx.paths.home,
  node: ctx.config.cluster.nodeName,
  env,
  /**
   * Reads command overrides again for each sign-in and test.
   *
   * @returns {Promise<Settings['providers']>}
   * Current provider settings including command overrides.
   */
  providers: () => ctx.services.settings.get('providers'),
});

/**
 * What tests a provider's accounts. A login done since the last look shows up
 * on the next one, instead of after the detection cache runs out.
 *
 * @param {ModuleContext} ctx - This node
 * @param {ProviderAdapter} adapter - The provider
 * @param {Detector} detector - The caching detector
 * @param {{ env?: NodeJS.ProcessEnv, fetch?: typeof fetch }} options - CLI
 * search path, and how provider APIs are reached
 * @returns {AccountTester} The tester
 */
const accountTester = (ctx, adapter, detector, { env, fetch: fetcher }) => {
  const test = createAccountTester(adapter, {
    ...loginSettings(ctx, env),
    fetch: fetcher,
  });

  return async (account, credential, stage) => {
    const result = await test(account, credential, stage);

    detector.invalidate(adapter.id);

    return result;
  };
};

/**
 * What a change of the settings must respect: who may run a local model
 * server, and what each provider can do.
 *
 * @param {ModuleContext} ctx - This node
 * @returns {SettingsValidator} The check
 */
const settingsValidator = ctx => (section, value, all, previous) =>
  (section === 'providers'
    ? serverUserProblem(value, ctx.config.executor.agentUser)
    : undefined) ?? validateProviderRoles(section, all, previous);

/**
 * The providers module: validates role settings against what each provider
 * can do, registers account testers, serves provider status and runs guided
 * sign-ins.
 *
 * @param
 * {{ terminals?: LoginTerminalFactory, env?: NodeJS.ProcessEnv, fetch?: typeof fetch }}
 * [options] - How sign-ins start their CLI (tests run them on pipes), the
 * environment detection runs in (default: the daemon's), and how local
 * runtimes and provider APIs are reached (tests use a fake)
 * @returns {Module} The module
 */
export const createProvidersModule = (options = {}) => {
  const detector = createDetector({ env: options.env });
  /** @type {(() => void | Promise<void>)[]} */
  let cleanups = [];
  /** @type {LoginSessions | null} */
  let logins = null;
  /** @type {ModelManager | null} */
  let models = null;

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
      ...loginSettings(ctx, options.env),
      terminals:
        options.terminals ?? createLoginTerminals({ runDir: ctx.paths.run }),
      /**
       * Forgets the provider's detection, so its new login shows at once.
       *
       * @param {string} provider - The provider signed in
       * @returns {void}
       */
      onFinished: provider => detector.invalidate(provider),
      onSignedIn: ctx.services.accounts.announceUsable,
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

      registerDetector(ctx, detector);
      models = startModels(ctx, detector, options.fetch);
      registerLoginSessions(ctx, loginsFor(ctx));

      // Tests bring their own terminals and leave the real tmux alone.
      if (!options.terminals) {
        await clearStaleLogins();
      }

      cleanups.push(
        services.settings.registerValidator(settingsValidator(ctx))
      );

      for (const adapter of listProviders()) {
        const tester = accountTester(ctx, adapter, detector, options);

        cleanups.push(services.accounts.registerTester(adapter.id, tester));
      }
    },

    /**
     * Unregisters what `start` registered and ends running sign-ins and
     * conformance checks, while the store is still open.
     */
    async stop() {
      await logins?.stopAll();
      models?.stop();

      for (const cleanup of cleanups) {
        await cleanup();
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
      registerLoginTools(app, ctx, detector, options.env);
      registerProviderRoutes(app, ctx, detector, loginsFor(ctx));
      registerModelRoutes(app, ctx);
      registerAcpRoutes(app, ctx);
      cleanups.push(registerConformRoute(app, ctx, detector, options.env));
    },
  };
};
