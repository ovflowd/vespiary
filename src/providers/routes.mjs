import { z } from 'zod';

import { requireRead } from '#api/auth/guard.mjs';
import { idParams, queryFlag, validate } from '#api/helpers.mjs';
import { invalid } from '#core/errors.mjs';
import { shellJoin, shellQuote } from '#core/shell.mjs';

import { accountHome } from './accounts.mjs';
import { getProvider, listProviders } from './registry.mjs';
import { adapterRoleProblem } from './roles.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Detector, DetectResult, ProviderAdapter } from './types.d.ts' */

const detectQuery = z.strictObject({ refresh: queryFlag });

/**
 * A provider's status: its settings, capabilities, detection and whether it
 * can fill each role.
 *
 * @param {ProviderAdapter} adapter - The provider
 * @param {Settings} all - Every settings section
 * @param {DetectResult} detected - What detection found
 * @returns {Record<string, unknown>} The status the API returns
 */
const describeProvider = (adapter, all, detected) => {
  const settings =
    all.providers[/** @type {keyof Settings['providers']} */ (adapter.id)];
  const orchestratorModel =
    all.orchestrator.provider === adapter.id ? all.orchestrator.model : null;
  const swarmModel = all.swarm.provider === adapter.id ? all.swarm.model : null;
  const providers = all.providers;

  return {
    id: adapter.id,
    label: adapter.label,
    enabled: settings.enabled,
    capabilities: adapter.capabilitiesFor(settings, detected),
    credentialEnv: adapter.credentialEnv,
    detected,
    roles: {
      orchestrator: adapterRoleProblem(
        adapter,
        {
          role: 'orchestrator',
          model: orchestratorModel,
          mode: all.orchestrator.mode,
          providers,
        },
        detected
      ),
      swarm: adapterRoleProblem(
        adapter,
        { role: 'swarm', model: swarmModel, jobMode: 'rw', providers },
        detected
      ),
      research: adapterRoleProblem(
        adapter,
        { role: 'swarm', model: swarmModel, jobMode: 'ro', providers },
        detected
      ),
    },
  };
};

/**
 * The per-account home a `cli_login` account runs with, and the command that
 * signs the CLI in there.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Account} account - The account to sign in
 * @returns {Promise<Record<string, unknown>>} Home, env, shell command and note
 */
const loginInstructions = async (ctx, account) => {
  const adapter = getProvider(account.provider);
  if (account.authKind !== 'cli_login') {
    const credential =
      account.authKind === 'api_key' ? 'an API key' : 'a token';
    throw invalid(`account ${account.id} uses ${credential}`);
  }

  if (!adapter.login) {
    throw invalid(
      `${adapter.label} has no CLI login: add an API key account instead`
    );
  }

  const providers = await ctx.services.settings.get('providers');
  const settings = /** @type {{ command?: string }} */ (
    providers[/** @type {keyof typeof providers} */ (adapter.id)]
  );
  const home = accountHome(ctx.paths.home, account.id);
  const env = adapter.credentialEnvFor('cli_login', null, home);
  const argv = [settings.command ?? adapter.id, ...adapter.login.args];
  const command = [
    ...Object.entries(env).map(
      ([name, value]) => `${name}=${shellQuote(value)}`
    ),
    shellJoin(argv),
  ];

  return {
    accountId: account.id,
    provider: adapter.id,
    home,
    env,
    command: command.join(' '),
    note: adapter.login.note,
  };
};

/**
 * Mounts the provider status routes and the CLI login instructions.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @param {Detector} detector - The caching detector
 */
export const registerProviderRoutes = (app, ctx, detector) => {
  app.get('/providers', { preHandler: requireRead() }, async request => {
    const { refresh } = validate(detectQuery, request.query);
    const all = await ctx.services.settings.getAll();
    const providers = [];
    for (const adapter of listProviders()) {
      const detected = await detector.detect(adapter.id, all.providers, {
        force: refresh,
      });
      providers.push(describeProvider(adapter, all, detected));
    }

    return { providers };
  });

  app.get('/providers/:id', { preHandler: requireRead() }, async request => {
    const { id } = validate(idParams, request.params);
    const { refresh } = validate(detectQuery, request.query);
    const adapter = getProvider(id);
    const all = await ctx.services.settings.getAll();
    const detected = await detector.detect(adapter.id, all.providers, {
      force: refresh,
    });

    return describeProvider(adapter, all, detected);
  });

  app.get(
    '/accounts/:id/login',
    { preHandler: requireRead() },
    async request => {
      const { id } = validate(idParams, request.params);
      const account = await ctx.services.accounts.get(id);

      return loginInstructions(ctx, account);
    }
  );
};
