import { z } from 'zod';

import { requireAdmin, requireRead } from '#api/auth/guard.mjs';
import { visibleProject } from '#api/auth/scope.mjs';
import { authOf, idParams, queryFlag, validate } from '#api/helpers.mjs';
import { effortLevels } from '#config/effort.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { signInQr, signInQrQuery } from '#core/qr.mjs';
import { shellJoin, shellQuote } from '#core/shell.mjs';
import { jobTotal, ownJobCapacity } from '#executor/capacity.mjs';

import { accountHome } from './accounts.mjs';
import {
  configuredCatalogue,
  discoverModels,
  modelDefaults,
} from './catalogue.mjs';
import { DETECT_REFRESH_FLOOR_MS } from './constants.mjs';
import { localModelName } from './local/models.mjs';
import { LOCAL_RUNTIMES } from './local/runtimes.mjs';
import { loginFlowsFor } from './login-cli.mjs';
import { loginNeeded } from './login.mjs';
import { providerRoles } from './provider-roles.mjs';
import { getProvider, listProviders } from './registry.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { JobCapacity } from '#executor/types.d.ts' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { LoginSessions } from './login-sessions.mjs' */
/**
 * @import {
 *   DetectResult,
 *   Detector,
 *   LoginOwner,
 *   ProviderAdapter,
 *   ProviderStatus,
 * } from './types.d.ts'
 */

export const detectQuery = z.strictObject({ refresh: queryFlag });

export const providerListQuery = detectQuery.extend({
  project: z.string().min(1).optional(),
  nodeAffinity: z.string().min(1).optional(),
});

/**
 * @param {ModuleContext} ctx - Daemon services
 * @param {FastifyRequest} request - Provider list request
 */
const listOptions = async (ctx, request) => {
  const { refresh, project, nodeAffinity } = validate(
    providerListQuery,
    request.query
  );
  if (!project) {
    return { refresh };
  }
  const { providerOverrides } = await visibleProject(
    ctx.services,
    authOf(request),
    project
  );
  return { refresh, target: { overrides: providerOverrides, nodeAffinity } };
};

export const loginStartBody = z.strictObject({
  method: z.string().min(1).max(64).optional(),
});

export const loginCodeBody = z.strictObject({
  code: z.string().trim().min(1).max(4096),
});

/**
 * @typedef {object} NodeInfo
 * @property {string} id - The node id
 * @property {string} name - `cluster.nodeName`
 * @property {string} mode - `cluster.mode`
 * @property {string} platform - `process.platform`, which decides the
 * providers its jobs can use
 * @property {number} capacity - How many jobs it runs at once, before runner
 * slots take theirs: 0 without the `agents` capability
 * @property {JobCapacity} jobCapacity - The limit it applies and where it
 * comes from
 */

/**
 * The node a status describes: logins live in each node's
 * `$VESPIARY_HOME/accounts/`, so one node's answer says nothing of another's.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<NodeInfo>} This node
 */
const nodeInfo = async ctx => {
  const { cluster } = ctx.config;
  // A node that runs no agents needs no login, like one with capacity 0.
  const jobCapacity = await ownJobCapacity(ctx);

  return {
    id: ctx.nodeId,
    name: cluster.nodeName,
    mode: cluster.mode,
    platform: process.platform,
    capacity: jobTotal(jobCapacity) ?? 0,
    jobCapacity,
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
      provider: adapter.id,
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
 * @param {{node:NodeInfo,target?:import('./provider-roles.mjs').JobTarget}} context - Host and job defaults
 * @returns {Record<string, unknown>} The status the API returns
 */
const describeProvider = (
  adapter,
  all,
  { detected, login },
  { node, target }
) => {
  const settings =
    all.providers[/** @type {keyof Settings['providers']} */ (adapter.id)];
  return {
    id: adapter.id,
    label: adapter.label,
    enabled: settings.enabled,
    capabilities: adapter.capabilitiesFor(settings, detected),
    credentialEnv: adapter.credentialEnv,
    detected,
    login: { ...login, needed: needsLogin(adapter, all, node) },
    node,
    ...providerRoles(adapter, all, detected, target),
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
  const settings =
    all.providers[/** @type {keyof Settings['providers']} */ (id)];
  const { preferredModels } = settings;
  const defaults = await modelDefaults(ctx, all, id);
  if (!(id in LOCAL_RUNTIMES)) {
    const known = new Set(preferredModels);
    if ('model' in settings && settings.model) {
      known.add(settings.model);
    }
    for (const role of [all.swarm, all.orchestrator]) {
      if (role.provider === id && role.model) {
        known.add(role.model);
      }
    }
    const listing = await discoverModels(
      ctx,
      id,
      refresh && authOf(request).role === 'admin'
    );
    return {
      provider: id,
      preferredModels,
      defaults,
      efforts: effortLevels(id),
      models: configuredCatalogue(id, settings, [...known], listing),
    };
  }
  const detected = await detector.detect(adapter.id, all.providers, {
    force: refresh && authOf(request).role === 'admin',
  });

  return {
    ...localModels(adapter, all, detected),
    preferredModels,
    defaults,
  };
};

/**
 * The per-account home a `cli_login` account runs with, the command that
 * signs the CLI in there by hand, and the guided sign-ins it can use. A
 * Claude OAuth token account gets only the guided `setup-token`.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Account} account - The account to sign in
 * @returns {Promise<Record<string, unknown>>} Home, env, shell command, note
 * and guided sign-ins
 */
const loginInstructions = async (ctx, account) => {
  const adapter = getProvider(account.provider);
  const flows = loginFlowsFor(account);
  if (account.authKind !== 'cli_login' && flows.length === 0) {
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
  const args =
    account.authKind === 'cli_login' ? adapter.login.args : ['setup-token'];
  const prefix = Object.entries(env).map(
    ([name, value]) => `${name}=${shellQuote(value)}`
  );
  /** @param {readonly string[]} flags - Arguments for the selected login method */
  const command = flags =>
    [...prefix, shellJoin([settings.command ?? adapter.id, ...flags])].join(
      ' '
    );

  return {
    accountId: account.id,
    provider: adapter.id,
    home,
    env,
    command: command(args),
    note: account.authKind === 'cli_login' ? adapter.login.note : null,
    flows: flows.map(flow => ({
      method: flow.method,
      label: flow.label,
      kind: flow.kind,
      command: command(flow.args),
    })),
    unguided: flows.length === 0 ? (adapter.login.unguided ?? null) : null,
  };
};

/**
 * Who calls, as the owner of the sign-ins they start: the same token or web
 * session, not only the same person.
 *
 * @param {FastifyRequest} request - The request
 * @returns {LoginOwner} The owner
 */
const ownerOf = request => {
  const auth = authOf(request);

  return {
    actor: auth.actor,
    personId: auth.personId,
    via: auth.via,
    key: `${auth.via}:${auth.tokenId ?? auth.sessionHash ?? auth.actor}`,
  };
};

/**
 * Keeps a sign-in's answer, which may carry its link and code, out of every
 * cache.
 *
 * @param {FastifyReply} reply - The reply
 * @returns {void}
 */
const noStore = reply => {
  reply.header('cache-control', 'no-store');
};

/**
 * Mounts the routes that start and stop an account's guided sign-in, admin
 * only.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @param {LoginSessions} logins - The node's sign-ins
 * @returns {void}
 */
const registerLoginRoutes = (app, ctx, logins) => {
  app.post(
    '/accounts/:id/login',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);
      const { method } = validate(loginStartBody, request.body);
      const account = await ctx.services.accounts.get(id);
      const ready = await ctx.services.accounts.ready(
        account.provider,
        account.id
      );
      if (!ready) {
        throw conflict('Review the account terms in the dashboard');
      }
      const session = await logins.start(account, {
        method,
        owner: ownerOf(request),
      });

      noStore(reply);
      reply.status(201);

      return session;
    }
  );

  // Any admin may stop an account's sign-in, whoever started it, so one
  // whose follower is gone does not hold the account until it times out.
  app.delete(
    '/accounts/:id/login',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);
      const account = await ctx.services.accounts.get(id);

      noStore(reply);

      return logins.cancelAccount(account.id);
    }
  );
};

/**
 * Mounts the routes of a running sign-in, admin only: follow it, draw its
 * link's QR code, paste its code, cancel it. Each answers only the token or
 * web session that started it.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {LoginSessions} logins - The node's sign-ins
 * @returns {void}
 */
const registerSessionRoutes = (app, logins) => {
  app.get(
    '/login-sessions/:id',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);

      noStore(reply);

      return logins.get(id, ownerOf(request));
    }
  );

  app.get(
    '/login-sessions/:id/qr',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);
      const { format } = validate(signInQrQuery, request.query);

      noStore(reply);

      return signInQr(logins.link(id, ownerOf(request)), format);
    }
  );

  app.post(
    '/login-sessions/:id/code',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);
      const { code } = validate(loginCodeBody, request.body);

      noStore(reply);

      return logins.submitCode(id, ownerOf(request), code);
    }
  );

  app.delete(
    '/login-sessions/:id',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);

      noStore(reply);

      return logins.cancel(id, ownerOf(request));
    }
  );
};

/**
 * Mounts the provider status routes, the CLI login instructions and the
 * guided sign-ins.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @param {Detector} detector - The caching detector
 * @param {LoginSessions} logins - The node's sign-ins
 */
export const registerProviderRoutes = (app, ctx, detector, logins) => {
  registerLoginRoutes(app, ctx, logins);
  registerSessionRoutes(app, logins);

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
    const { refresh, target } = await listOptions(ctx, request);
    const all = await ctx.services.settings.getAll();
    const accounts = await ctx.services.accounts.list({ enabled: true });
    const node = await nodeInfo(ctx);
    const providers = [];
    for (const adapter of listProviders()) {
      const status = await statusOf(adapter, all, {
        accounts,
        force: refresh,
        admin: authOf(request).role === 'admin',
      });
      providers.push(describeProvider(adapter, all, status, { node, target }));
    }

    return { node, providers, defaultMode: all.swarm.defaultMode };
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

    const node = await nodeInfo(ctx);

    return describeProvider(adapter, all, status, { node });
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
