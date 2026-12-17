import { z } from 'zod';

import { requireRead } from '#api/auth/guard.mjs';
import { authOf, idParams, queryFlag, validate } from '#api/helpers.mjs';
import { invalid } from '#core/errors.mjs';
import { shellJoin, shellQuote } from '#core/shell.mjs';

import { accountHome } from './accounts.mjs';
import { DETECT_REFRESH_FLOOR_MS } from './constants.mjs';
import { localModelName } from './local/models.mjs';
import { LOCAL_RUNTIMES } from './local/runtimes.mjs';
import { loginNeeded } from './login.mjs';
import { getProvider, listProviders } from './registry.mjs';
import { adapterRoleProblem } from './roles.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   DetectResult,
 *   Detector,
 *   ProviderAdapter,
 *   ProviderStatus,
 * } from './types.d.ts'
 */

const detectQuery = z.strictObject({ refresh: queryFlag });

/**
 * @typedef {object} NodeInfo
 * @property {string} id - The node id
 * @property {string} name - `cluster.nodeName`
 * @property {string} mode - `cluster.mode`
 * @property {number} capacity - How many jobs it runs at once
 */

/**
 * The node a status describes: logins live in each node's
 * `$VESPIARY_HOME/accounts/`, so one node's answer says nothing of another's.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Settings} all - Every settings section
 * @returns {NodeInfo} This node
 */
const nodeInfo = (ctx, all) => {
  const { cluster } = ctx.config;

  return {
    id: ctx.nodeId,
    name: cluster.nodeName,
    mode: cluster.mode,
    capacity: cluster.capacity ?? all.swarm.maxConcurrentJobs,
  };
};

/**
 * Whether this node needs the provider signed in, by the rule doctor shares.
 * A disabled provider never does; clients tell that case apart by `enabled`.
 *
 * @param {ProviderAdapter} adapter - The provider
 * @param {Settings} all - Every settings section
 * @param {NodeInfo} node - This node
 * @returns {boolean} True when a missing login here is a problem
 */
const needsLogin = (adapter, all, node) => {
  const settings =
    all.providers[/** @type {keyof Settings['providers']} */ (adapter.id)];

  return (
    settings.enabled &&
    loginNeeded({
      mode: node.mode,
      capacity: node.capacity,
      orchestrates:
        all.orchestrator.enabled && all.orchestrator.provider === adapter.id,
    })
  );
};

/**
 * A provider's status: its settings, capabilities, detection and whether it
 * can fill each role.
 *
 * @param {ProviderAdapter} adapter - The provider
 * @param {Settings} all - Every settings section
 * @param {ProviderStatus} status - What detection found, and the login
 * @param {NodeInfo} node - The node the status describes
 * @returns {Record<string, unknown>} The status the API returns
 */
const describeProvider = (adapter, all, { detected, login }, node) => {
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
    login: { ...login, needed: needsLogin(adapter, all, node) },
    node,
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
 * The models a local runtime on this node has, marking the configured one.
 *
 * @param {ProviderAdapter} adapter - The provider
 * @param {Settings} all - Every settings section
 * @param {DetectResult} detected - What detection found
 * @returns {Record<string, unknown>} The runtime's models and state
 * @throws {VespiaryError} E_INVALID for a provider that is not local
 */
const localModels = (adapter, all, detected) => {
  const local = detected.local;
  const runtime =
    LOCAL_RUNTIMES[/** @type {keyof typeof LOCAL_RUNTIMES} */ (adapter.id)];
  if (!local || !runtime) {
    throw invalid(
      `${adapter.label} is not a local model runtime: only ollama and mlx list models`
    );
  }

  const settings = /** @type {{ model?: string | null }} */ (
    all.providers[/** @type {keyof Settings['providers']} */ (adapter.id)]
  );
  const configured = settings.model ?? null;
  const name = localModelName(runtime, configured);

  return {
    provider: adapter.id,
    url: local.url,
    supported: local.supported,
    running: local.running,
    version: local.version ?? null,
    model: configured,
    modelPulled: local.modelPulled,
    models: local.models.map(model => ({
      ...model,
      configured: model.name === name,
    })),
  };
};

/**
 * `GET /providers/:id/models`: a refresh asks the runtime again, for an
 * admin only, like the status routes.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Detector} detector - The caching detector
 * @param {FastifyRequest} request - The request
 * @returns {Promise<Record<string, unknown>>} The runtime's models
 */
const modelsRoute = async (ctx, detector, request) => {
  const { id } = validate(idParams, request.params);
  const { refresh } = validate(detectQuery, request.query);
  const adapter = getProvider(id);
  const all = await ctx.services.settings.getAll();
  const detected = await detector.detect(adapter.id, all.providers, {
    force: refresh && authOf(request).role === 'admin',
  });

  return localModels(adapter, all, detected);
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
  /**
   * Detects a provider and its login with this node's enabled accounts.
   *
   * @param {ProviderAdapter} adapter - The provider
   * @param {Settings} all - Every settings section
   * @param
   * {{ accounts: Account[], force: boolean, admin: boolean }}
   * opts - The accounts, whether to skip the cache and whether an admin asks
   * @returns {Promise<ProviderStatus>} The detection and the login
   */
  const statusOf = (adapter, all, { accounts, force, admin }) =>
    detector.status(adapter.id, all.providers, {
      accounts,
      home: ctx.paths.home,
      force,
      // A refresh runs the CLI in every login account's home, so only an
      // admin may set that off at will.
      refreshFloorMs: admin ? 0 : DETECT_REFRESH_FLOOR_MS,
    });

  app.get('/providers', { preHandler: requireRead() }, async request => {
    const { refresh } = validate(detectQuery, request.query);
    const all = await ctx.services.settings.getAll();
    const accounts = await ctx.services.accounts.list({ enabled: true });
    const node = nodeInfo(ctx, all);
    const providers = [];
    for (const adapter of listProviders()) {
      const status = await statusOf(adapter, all, {
        accounts,
        force: refresh,
        admin: authOf(request).role === 'admin',
      });
      providers.push(describeProvider(adapter, all, status, node));
    }

    return { node, providers };
  });

  app.get('/providers/:id', { preHandler: requireRead() }, async request => {
    const { id } = validate(idParams, request.params);
    const { refresh } = validate(detectQuery, request.query);
    const adapter = getProvider(id);
    const all = await ctx.services.settings.getAll();
    const accounts = await ctx.services.accounts.list({
      provider: adapter.id,
      enabled: true,
    });
    const status = await statusOf(adapter, all, {
      accounts,
      force: refresh,
      admin: authOf(request).role === 'admin',
    });

    return describeProvider(adapter, all, status, nodeInfo(ctx, all));
  });

  app.get('/providers/:id/models', { preHandler: requireRead() }, request =>
    modelsRoute(ctx, detector, request)
  );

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
